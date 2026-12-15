import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ProjectTrustState } from "@drone/shared";
import { createLogger } from "../log";
import { loadWorkspaces, removeAllowedPattern } from "../project/workspace-store";
import type { RegisteredSession } from "../session/registry";
import type { SessionHost } from "./session-host";

type TrustHost = Pick<
	SessionHost,
	"options" | "projectTrust" | "trustHandlers" | "registry" | "sessionEngine"
> & {
	readonly resources?: Pick<SessionHost["resources"], "invalidateSlashCommandCache">;
};
type AllowedHost = Pick<SessionHost, "registry" | "approvals">;

const log = createLogger("project-trust");

const ALWAYS_TRUSTED: ProjectTrustState = { trusted: true, decision: null, protectedResources: false };

const canonical = (path: string) => {
	try {
		return realpathSync(resolve(path));
	} catch {
		return resolve(path);
	}
};

/** 只读查询（渲染端读状态用）：不弹窗、不写盘；无人值守（projectTrust=false）时一律信任 */
export function readProjectTrustState(host: TrustHost, cwd: string): ProjectTrustState {
	if (host.options.projectTrust === false) return ALWAYS_TRUSTED;
	return host.projectTrust.read(cwd);
}

/**
 * 信任补救入口：重新弹信任确认（已有决定也照弹），只有用户在信任窗里作答才会改 trust.json。
 * 改动后把同项目（含子目录）里的会话按新信任态重载，免得已开的会话继续按旧态扣下回复；忙的会话等这一轮结束再重载。
 */
export async function reviewProjectTrustState(host: TrustHost, cwd: string): Promise<ProjectTrustState> {
	if (host.options.projectTrust === false) return ALWAYS_TRUSTED;
	if (host.trustHandlers.size === 0) throw new Error("No trust dialog is available");
	const chosen = await host.projectTrust.review(cwd);
	const state = host.projectTrust.read(cwd);
	if (chosen !== undefined) {
		host.resources?.invalidateSlashCommandCache();
		await reloadProjectSessions(host, cwd);
	}
	return state;
}

/** dir 是 root 本身或在 root 之下（信任按最近的上层决定继承，子目录里的会话也受影响） */
const within = (dir: string, root: string) => {
	const rel = relative(resolve(root), resolve(dir));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

async function reloadProjectSessions(host: TrustHost, cwd: string): Promise<void> {
	const target = canonical(cwd);
	for (const entry of host.registry.list()) {
		if (!within(canonical(entry.cwd), target)) continue;
		// 按会话自己的目录重读：子目录可能有自己的决定，也可能继承这次的改动
		const trusted = host.projectTrust.read(entry.cwd).trusted;
		if (entry.session.settingsManager.isProjectTrusted() === trusted) continue;
		if (busy(entry)) deferReload(host, entry, trusted);
		else await reloadEntry(host, entry, trusted);
	}
}

const busy = ({ session }: RegisteredSession) => session.isStreaming || session.isCompacting;

async function reloadEntry(host: TrustHost, entry: RegisteredSession, trusted: boolean): Promise<void> {
	await host.sessionEngine.reloadWithTrust(entry.session, trusted);
}

/**
 * 忙的会话要等这一轮结束才能重载。收回信任当场生效：先把信任态记成不信任，这一轮里按信任态放行的调用
 * （项目子智能体、记忆写入、插件能力等）立即拒绝；空下来后按那时的信任态重载资源（卸掉项目扩展）。
 */
function deferReload(host: TrustHost, entry: RegisteredSession, trusted: boolean): void {
	if (!trusted) entry.session.settingsManager.setProjectTrusted(false);
	const { sessionId } = entry.session;
	void entry.session
		.waitForIdle()
		.then(() => {
			if (host.registry.get(sessionId) !== entry) return;
			const now = host.projectTrust.read(entry.cwd).trusted;
			return busy(entry) ? deferReload(host, entry, now) : reloadEntry(host, entry, now);
		})
		.catch((error: unknown) => log.error("trust reload after idle failed", sessionId, String(error)));
}

/** 只读：「本项目总是允许」记下的条目（workspaces.json allowed[]） */
export function listProjectAllowed(agentDir: string, cwd: string): string[] {
	return loadWorkspaces(agentDir).projects[resolve(cwd)]?.allowed ?? [];
}

/**
 * 撤销一条「本项目总是允许」：只删不加，返回剩下的条目。
 * 答「本项目总是」时同一标题也记进了会话的内存放行表，这里一并忘掉，本项目已开的会话下次同类调用会重新询问。
 */
export function revokeProjectAllowed(
	host: AllowedHost,
	agentDir: string,
	cwd: string,
	pattern: string,
): string[] {
	removeAllowedPattern(agentDir, cwd, pattern);
	for (const entry of host.registry.list()) {
		if (resolve(entry.cwd) === resolve(cwd)) host.approvals.getGate(entry.session.sessionId)?.forget(pattern);
	}
	return listProjectAllowed(agentDir, cwd);
}
