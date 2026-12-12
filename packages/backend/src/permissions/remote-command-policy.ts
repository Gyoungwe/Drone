import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { PermissionMode } from "@drone/shared";
import {
	AUDIT_MAX_BYTES,
	auditTail,
	evaluateBashCommand,
	irreversibleCommand,
	irreversibleMessage,
	type PermissionAuditEntry,
	permissionAuditPath,
} from "@gyoungwe/drone-contracts/permissions";
import { atomicWriteFileSync } from "../atomic-write";
import { createLogger } from "../log";
import { loadPermissionConfig } from "./settings";
import { normalizeSshHostTarget, sshRoutineSessionKey } from "./ssh-host-scope";

/** Remote commands reuse local bash rules and irreversible-command classification. */
export type RemoteVerdict =
	| { action: "allow" }
	| { action: "deny"; reason: string }
	| {
			action: "ask";
			title: string;
			reason?: string;
			sessionOnly: boolean;
			explicit?: boolean;
			sessionScope?: "ssh-host-routine";
	  };

export interface RemoteCommandContext {
	/** 会话目录（项目记忆的键，与权限门控的 projectRoot 同口径）。 */
	projectRoot?: string;
	sessionId?: string;
	host?: string;
	username?: string;
	port?: number;
}

/** 由组合根接线：按会话取权限模式。 */
export type RemoteCommandPolicy = (command: string, context: RemoteCommandContext) => RemoteVerdict;

/** 远程命令按「在远程主机上跑」求值（任何 rm 都算远程删除）；包一层 `ssh host '…'` 交给固定清单。 */
function remoteIrreversible(command: string) {
	const quoted = `'${command.replaceAll("'", `'\\''`)}'`;
	return irreversibleCommand(`ssh remote ${quoted}`) ?? irreversibleCommand(command);
}

export function makeRemoteCommandPolicy(options: {
	agentDir: string;
	mode: (sessionId: string | undefined) => PermissionMode;
}): RemoteCommandPolicy {
	const audit = permissionAuditPath(options.agentDir);
	return (command, context) => {
		const config = loadPermissionConfig(options.agentDir);
		const evaluated = evaluateBashCommand(config.rules, command, "ask");
		if (config.enabled && evaluated.action === "deny")
			return { action: "deny", reason: "Blocked by permission rule (bash rules apply to remote commands)." };
		const irreversible = remoteIrreversible(command);
		if (irreversible)
			return {
				action: "ask",
				title: `ssh: ${command}`,
				reason: irreversibleMessage(irreversible.kind),
				sessionOnly: true,
				explicit: true,
			};
		const target = context.host
			? normalizeSshHostTarget({ host: context.host, username: context.username, port: context.port })
			: undefined;
		if (!target)
			return {
				action: "ask",
				title: `ssh: ${command}`,
				reason: "The SSH target cannot be identified, so this request can only be approved once.",
				sessionOnly: true,
				explicit: true,
			};
		if (!config.enabled) return { action: "allow" };
		const fullAccess = options.mode(context.sessionId) === "fullAccess";
		if (evaluated.action === "allow") return { action: "allow" };
		if (fullAccess) {
			auditRemote(audit, {
				t: new Date().toISOString(),
				sessionId: context.sessionId,
				tool: "ssh",
				action: evaluated.action,
				text: evaluated.segment.slice(0, 500),
				cwd: context.projectRoot,
			});
			return { action: "allow" };
		}
		return {
			action: "ask",
			title: sshRoutineSessionKey(target),
			reason: `Allow routine SSH commands on ${target} for this session only. Irreversible commands still need individual approval.`,
			sessionOnly: true,
			sessionScope: "ssh-host-routine",
		};
	};
}

function auditRemote(path: string, entry: PermissionAuditEntry) {
	try {
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, `${JSON.stringify(entry)}\n`);
		if (statSync(path).size > AUDIT_MAX_BYTES) {
			atomicWriteFileSync(path, auditTail(readFileSync(path, "utf8")));
		}
	} catch (error) {
		createLogger("remote-permission").warn("SSH audit failed", error);
	}
}
