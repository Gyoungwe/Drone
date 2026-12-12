import { createLogger } from "@drone/backend";
import type {
	BuiltinResearchSkillSource,
	ResearchSkillSource,
	ResearchSkillUpdateState,
} from "@drone/shared";
import { OFFICIAL_RESEARCH_SKILL_SOURCES } from "@gyoungwe/drone-contracts";
import { app } from "electron";
import {
	createResearchSkillUpdater,
	type ResearchSkillUpdater,
	type ResearchSkillUpdaterEvent,
} from "./research-skills";
import { readSkillRepositoryInstall } from "./skill-repositories";
import { systemFetch } from "./system-fetch";

const log = createLogger("research-skill-updater");

type Listener = (state: ResearchSkillUpdateState) => void;
type PackPin = { commit: string; archiveSha256: string };

const bridgeState: {
	updater: ResearchSkillUpdater | null;
	lastState: ResearchSkillUpdateState | null;
	listeners: Set<Listener>;
	onPacksChanged: (() => Promise<void>) | null;
} = {
	updater: null,
	lastState: null,
	listeners: new Set(),
	onPacksChanged: null,
};

function emit(state: ResearchSkillUpdateState): void {
	bridgeState.lastState = state;
	for (const listener of bridgeState.listeners) listener(state);
}

function toPublicState(event: ResearchSkillUpdaterEvent): ResearchSkillUpdateState {
	if (event.phase === "error") log.warn("research skill updater error", event.message);
	return event;
}

export function configureResearchSkillUpdater(options: {
	agentDir: string;
	userDataDir: string;
	onPacksChanged?: () => Promise<void>;
}): void {
	bridgeState.lastState = null;
	if (options.onPacksChanged !== undefined) {
		bridgeState.onPacksChanged = options.onPacksChanged;
	}
	bridgeState.updater = createResearchSkillUpdater({
		agentDir: options.agentDir,
		fetchImpl: systemFetch,
		onEvent: (event) => emit(toPublicState(event)),
		onPacksChanged: async () => {
			if (!bridgeState.onPacksChanged) return;
			try {
				await bridgeState.onPacksChanged();
			} catch (error) {
				log.warn("session reload after research skill update failed", error);
			}
		},
	});
}

export function setResearchSkillReloadHandler(handler: (() => Promise<void>) | null): void {
	bridgeState.onPacksChanged = handler;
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

export async function checkResearchSkillUpdates(sourceId?: BuiltinResearchSkillSource): Promise<void> {
	if (!bridgeState.updater) return;
	await bridgeState.updater.checkUpdates(sourceId ? [sourceId] : undefined);
}

export async function updateResearchSkills(sourceId?: BuiltinResearchSkillSource): Promise<void> {
	if (!bridgeState.updater) return;
	await bridgeState.updater.updatePacks(sourceId ? [sourceId] : undefined);
}

export function restartForResearchSkills(): void {
	if (!app.isPackaged) return;
	app.relaunch();
	app.exit(0);
}
