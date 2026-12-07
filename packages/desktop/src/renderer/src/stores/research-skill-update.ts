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

const subscription = { active: false };

export function initResearchSkillUpdateStore(): void {
	if (subscription.active) return;
	subscription.active = true;
	getPi().onResearchSkillUpdateEvent((state) => useResearchSkillUpdateStore.setState({ state }));
}
