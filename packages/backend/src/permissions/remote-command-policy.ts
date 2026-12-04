import { resolve } from "node:path";
import type { PermissionMode } from "@drone/shared";
import { loadWorkspaces } from "../project/workspace-store";
import { PermissionAuditLog, permissionAuditPath } from "./audit";
import { loadPermissionConfig } from "./config";
import { irreversibleCommand, irreversibleMessage } from "./irreversible";
import { bashAskTitle, evaluateBashCommand, evaluateBashSegment, memoryVerdict } from "./pattern";

/**
 * 远程命令（ssh 工具与生信探测）按本机 bash 的同一套规则求值（T690）：同一份 permissions.json 的 bash 规则、
 * 按段取最严、不可逆清单与下载后执行清单（远程删除、集群提交/取消在清单里）。「总是允许」用和 bash 相同的
 * 模式键，只是工具名换成 `ssh:`（项目记忆里 `ssh: git status*`），本机与远程互不顶替。
 */
export type RemoteVerdict =
	| { action: "allow" }
	| { action: "deny"; reason: string }
	| { action: "ask"; title: string; reason?: string; sessionOnly: boolean };

export interface RemoteCommandContext {
	/** 会话目录（项目记忆的键，与权限门控的 projectRoot 同口径）。 */
	projectRoot?: string;
	sessionId?: string;
}

/** 由组合根接线：按会话取权限模式。 */
export type RemoteCommandPolicy = (command: string, context: RemoteCommandContext) => RemoteVerdict;

const SSH_KEY = "ssh: ";
const BASH_KEY = "bash: ";

/** 远程命令按「在远程主机上跑」求值（任何 rm 都算远程删除）；包一层 `ssh host '…'` 交给固定清单。 */
function remoteIrreversible(command: string) {
	const quoted = `'${command.replaceAll("'", `'\\''`)}'`;
	return irreversibleCommand(`ssh remote ${quoted}`) ?? irreversibleCommand(command);
}

const toSshKey = (key: string) =>
	key.startsWith(BASH_KEY) ? `${SSH_KEY}${key.slice(BASH_KEY.length)}` : key;

function rememberedKeys(agentDir: string, projectRoot: string | undefined): string[] {
	if (!projectRoot) return [];
	const allowed = loadWorkspaces(agentDir).projects[resolve(projectRoot)]?.allowed ?? [];
	return allowed
		.filter((key) => key.startsWith(SSH_KEY))
		.map((key) => `${BASH_KEY}${key.slice(SSH_KEY.length)}`);
}

export function makeRemoteCommandPolicy(options: {
	agentDir: string;
	mode: (sessionId: string | undefined) => PermissionMode;
}): RemoteCommandPolicy {
	const audit = new PermissionAuditLog(permissionAuditPath(options.agentDir));
	return (command, context) => {
		const config = loadPermissionConfig(options.agentDir);
		if (!config.enabled) return { action: "allow" };
		const fullAccess = options.mode(context.sessionId) === "fullAccess";
		const evaluated = evaluateBashCommand(config.rules, command, "ask");
		const irreversible = evaluated.action !== "deny" && !fullAccess ? remoteIrreversible(command) : undefined;
		const action = irreversible ? "ask" : evaluated.action;
		if (action === "allow") return { action };
		if (fullAccess) {
			audit.record({
				t: new Date().toISOString(),
				sessionId: context.sessionId,
				tool: "ssh",
				action,
				text: evaluated.segment.slice(0, 500),
				cwd: context.projectRoot,
			});
			return { action: "allow" };
		}
		if (action === "deny")
			return { action, reason: "Blocked by permission rule (bash rules apply to remote commands)." };
		const remembered = irreversible ? [] : rememberedKeys(options.agentDir, context.projectRoot);
		const ruleAllows = (segment: string) => evaluateBashSegment(config.rules, segment, "ask") === "allow";
		const verdict = memoryVerdict("bash", command, remembered, ruleAllows);
		if (verdict.remembered) return { action: "allow" };
		if (irreversible)
			return {
				action,
				title: `${SSH_KEY}${command}`,
				reason: irreversibleMessage(irreversible.kind),
				sessionOnly: true,
			};
		const ask = bashAskTitle(command, verdict.pending, evaluated.segment);
		return { action, title: toSshKey(ask.title), sessionOnly: ask.sessionOnly };
	};
}
