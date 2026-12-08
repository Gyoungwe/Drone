import type { BuiltinResearchSkillSource, ResearchSkillUpdateState } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";

interface ResearchSkillUpdateStore {
	state: ResearchSkillUpdateState | null;
	/** Read local installed status without touching the network. */
	loadStatus: () => Promise<void>;
	/** Explicit user action; no startup/timer check is performed by the store. */
	check: (sourceId?: BuiltinResearchSkillSource) => Promise<void>;
	/** Explicit user action to download, license-filter and install into Pi native skills dir. */
	update: (sourceId?: BuiltinResearchSkillSource) => Promise<void>;
}

export const useResearchSkillUpdateStore = create<ResearchSkillUpdateStore>()((set) => ({
	state: null,
	loadStatus: async () => {
		const pi = getPi();
		if (typeof pi.getResearchSkillStatus !== "function") return;
		const status = await pi.getResearchSkillStatus();
		set((prev) => (prev.state ? prev : { state: status }));
	},
	check: (sourceId) => (sourceId ? getPi().checkResearchSkills(sourceId) : getPi().checkResearchSkills()),
	update: (sourceId) => (sourceId ? getPi().updateResearchSkills(sourceId) : getPi().updateResearchSkills()),
}));

const subscription: { unsub: (() => void) | null } = { unsub: null };

/** 退订并复位科研技能更新事件监听（幂等，用于卸载或移动端重配切换 window.pi） */
export function resetResearchSkillUpdateStore(): void {
	const unsub = subscription.unsub;
	subscription.unsub = null;
	unsub?.();
}

export function initResearchSkillUpdateStore(): () => void {
	if (!subscription.unsub) {
		subscription.unsub = getPi().onResearchSkillUpdateEvent((state) =>
			useResearchSkillUpdateStore.setState({ state }),
		);
	}
	return resetResearchSkillUpdateStore;
}
