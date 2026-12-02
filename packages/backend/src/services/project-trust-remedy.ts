import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { ProjectTrustState } from "@drone/shared";
import { loadWorkspaces, removeAllowedPattern } from "../project/workspace-store";
import type { SessionHost } from "./session-host";

type TrustHost = Pick<
	SessionHost,
	"options" | "projectTrust" | "trustHandlers" | "registry" | "sessionEngine" | "reapplyCapabilities"
>;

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
 * 改动后把同项目里空闲会话按新信任态重载，免得已开的会话继续按旧态扣下回复；忙的会话跳过，下次打开生效。
 */
export async function reviewProjectTrustState(host: TrustHost, cwd: string): Promise<ProjectTrustState> {
	if (host.options.projectTrust === false) return ALWAYS_TRUSTED;
	if (host.trustHandlers.size === 0) throw new Error("No trust dialog is available");
	const chosen = await host.projectTrust.review(cwd);
	const state = host.projectTrust.read(cwd);
	if (chosen !== undefined) await reloadProjectSessions(host, cwd, state.trusted);
	return state;
}

async function reloadProjectSessions(host: TrustHost, cwd: string, trusted: boolean): Promise<void> {
	const target = canonical(cwd);
	for (const entry of host.registry.list()) {
		if (canonical(entry.cwd) !== target) continue;
		if (entry.session.settingsManager.isProjectTrusted() === trusted) continue;
		if (entry.session.isStreaming || entry.session.isCompacting) continue;
		await host.sessionEngine.reloadWithTrust(entry.session, trusted);
		host.reapplyCapabilities(entry.session.sessionId);
	}
}

/** 只读：「本项目总是允许」记下的条目（workspaces.json allowed[]） */
export function listProjectAllowed(agentDir: string, cwd: string): string[] {
	return loadWorkspaces(agentDir).projects[resolve(cwd)]?.allowed ?? [];
}

/** 撤销一条「本项目总是允许」：只删不加，返回剩下的条目 */
export function revokeProjectAllowed(agentDir: string, cwd: string, pattern: string): string[] {
	removeAllowedPattern(agentDir, cwd, pattern);
	return listProjectAllowed(agentDir, cwd);
}
