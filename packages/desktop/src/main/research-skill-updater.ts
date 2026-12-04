import { createLogger } from "@drone/backend";
import type { ResearchSkillSource, ResearchSkillUpdateState } from "@drone/shared";
import {
	createResearchSkillUpdater,
	OFFICIAL_RESEARCH_SKILL_SOURCES,
	type ResearchSkillUpdater,
	type ResearchSkillUpdaterEvent,
} from "@gyoungwe/drone-harness/research-skills";
import { app } from "electron";
import { readSkillRepositoryInstall } from "./skill-repositories";

const log = createLogger("research-skill-updater");

type Listener = (state: ResearchSkillUpdateState) => void;
type PackPin = { commit: string; archiveSha256: string };

const bridgeState: {
	updater: ResearchSkillUpdater | null;
	lastState: ResearchSkillUpdateState | null;
	listeners: Set<Listener>;
} = {
	updater: null,
	lastState: null,
	listeners: new Set(),
};

function emit(state: ResearchSkillUpdateState): void {
	bridgeState.lastState = state;
	for (const listener of bridgeState.listeners) listener(state);
}

function toPublicState(event: ResearchSkillUpdaterEvent): ResearchSkillUpdateState {
	if (event.phase === "error") log.warn("research skill updater error", event.message);
	return event;
}

export function configureResearchSkillUpdater(options: { agentDir: string; userDataDir: string }): void {
	bridgeState.lastState = null;
	bridgeState.updater = createResearchSkillUpdater({
		agentDir: options.agentDir,
		onEvent: (event) => emit(toPublicState(event)),
	});
}

export function onResearchSkillUpdateState(cb: Listener): () => void {
	bridgeState.listeners.add(cb);
	return () => {
		bridgeState.listeners.delete(cb);
	};
}

export function getResearchSkillStatus(): ResearchSkillUpdateState {
	if (bridgeState.lastState) return bridgeState.lastState;
	if (!bridgeState.updater) {
		return {
			phase: "idle",
			packs: OFFICIAL_RESEARCH_SKILL_SOURCES.map((source) => ({
				id: source.id,
				repository: source.repository,
				installedCommit: null,
				skillCount: 0,
				updateAvailable: false,
			})),
		};
	}
	return { phase: "idle", packs: bridgeState.updater.getStatus() };
}

/**
 * Official research skill packs install directly into Pi's native `<agentDir>/skills/research-packs/<id>`
 * and are discovered natively by Pi. Only custom user skill repositories still pass via additionalSkillPaths.
 */
export function readResearchSkillPackInstall(userDataDir: string): {
	sourceRoots: Partial<Record<ResearchSkillSource, string>>;
	sourcePins: Partial<Record<ResearchSkillSource, PackPin>>;
	additionalSkillPaths: string[];
	warnings: string[];
} {
	const custom = readSkillRepositoryInstall(userDataDir);
	return {
		sourceRoots: {},
		sourcePins: {},
		additionalSkillPaths: custom.paths,
		warnings: [...custom.warnings],
	};
}

export async function checkResearchSkillUpdates(): Promise<void> {
	if (!bridgeState.updater) return;
	await bridgeState.updater.checkUpdates();
}

export async function updateResearchSkills(): Promise<void> {
	if (!bridgeState.updater) return;
	await bridgeState.updater.updatePacks();
}

export function restartForResearchSkills(): void {
	if (!app.isPackaged) return;
	app.relaunch();
	app.exit(0);
}
