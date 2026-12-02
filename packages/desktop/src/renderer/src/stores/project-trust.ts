import type { ProjectTrustState } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { useSessionsStore } from "./sessions";
import { pushToast } from "./toasts";

interface ProjectTrustStoreState {
	/** 只读查询的缓存（按 cwd）；只由 refresh / review 写入 */
	states: Record<string, ProjectTrustState>;
	/** 只读查询：不弹窗、不写盘 */
	refresh: (cwd: string) => Promise<ProjectTrustState>;
	/**
	 * 补救入口：请宿主重新弹信任确认（信任 / 取消信任都经用户在信任窗里作答），
	 * 结果写回缓存并让斜杠菜单按新信任态重拉。渲染端没有直接设值的接口。
	 */
	review: (cwd: string) => Promise<ProjectTrustState>;
}

export const useProjectTrustStore = create<ProjectTrustStoreState>((set) => {
	const remember = (cwd: string, state: ProjectTrustState) => {
		set((s) => ({ states: { ...s.states, [cwd]: state } }));
		return state;
	};
	return {
		states: {},
		refresh: async (cwd) => remember(cwd, await getPi().getProjectTrust(cwd)),
		review: async (cwd) => {
			const before = useProjectTrustStore.getState().states[cwd];
			const state = remember(cwd, await getPi().reviewProjectTrust(cwd));
			useSessionsStore.setState((s) => ({ trustVersion: s.trustVersion + 1 }));
			if (before && before.trusted !== state.trusted)
				pushToast(
					"info",
					state.trusted ? "workbench.v2Composer.trustGranted" : "workbench.v2Composer.trustRevoked",
				);
			return state;
		},
	};
});

/** 发送目标所在项目：已开的会话取它的 cwd，否则取当前选中的目录 */
export function sendTargetCwd(activeSessionId: string | null): string | null {
	const state = useSessionsStore.getState();
	const session = activeSessionId ? state.sessions.find((s) => s.sessionId === activeSessionId) : undefined;
	return session?.cwd ?? state.cwd;
}

/**
 * 发送前的信任引导：项目已信任直接放行；未信任先弹信任确认，用户信任后才发送，
 * 选「不信任」就不发送并说明原因（草稿留在输入框）。
 */
export async function confirmTrustBeforeSend(cwd: string | null): Promise<boolean> {
	if (!cwd) return true;
	const store = useProjectTrustStore.getState();
	if ((await store.refresh(cwd)).trusted) return true;
	if ((await store.review(cwd)).trusted) return true;
	// 按需加载文案：本模块被很多无 DOM 的单测间接引用，i18n 初始化要读 localStorage
	const { translate, useI18nStore } = await import("../i18n");
	const detail = translate(useI18nStore.getState().language, "workbench.v2Composer.trustBlockedDetail");
	pushToast("warning", "workbench.v2Composer.trustBlocked", detail);
	return false;
}
