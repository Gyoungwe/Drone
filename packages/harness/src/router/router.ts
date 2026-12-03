import { dirname } from "node:path";
import type { ExtensionAPI, ModelRegistry, Skill } from "@earendil-works/pi-coding-agent";
import { createModelLayer, type ModelLayer, modelHints, startBriefFill } from "../models/layer.ts";
import { resolveModelSettings } from "../models/settings.ts";
import { classifyEntry, diagnosticLines, type IndexedEntry } from "./classify.ts";
import type { RouterConfig } from "./config.ts";
import { connectorEntries, isContributedEntry, skillEntries, toolEntries } from "./entries.ts";
import { DIRECTORY_SKILL, directoryDescription } from "./render.ts";
import { directorySkillFile, type IndexChange, indexFingerprint, persistIndex } from "./store.ts";

/** Connectors answer synchronously on this channel; with no listener the index simply has no connectors. */
export const CONTRIBUTE_CHANNEL = "drone:capability-index/contribute/v1";
export const LOAD_TOOL = "capability_load";

export interface ContributeRequest {
	v: 1;
	contribute(entries: unknown[]): void;
}

/** Per-extension-instance router state; one instance lives as long as its Pi session runtime. */
export interface RouterState {
	config?: RouterConfig;
	entries: IndexedEntry[];
	fingerprint?: string;
	dirty: boolean;
	stopPolling?: () => void;
	/** Created with the config at session_start. */
	models?: ModelLayer;
	/** Diagnostics already shown in this session, so each is warned about once. */
	warned: Set<string>;
}

export function createRouterState(): RouterState {
	return { entries: [], dirty: true, warned: new Set() };
}

export function requireConfig(state: RouterState): RouterConfig {
	if (!state.config) throw new Error("drone-harness router used before session_start resolved its config");
	return state.config;
}

export function requireModels(state: RouterState): ModelLayer {
	state.models ??= createModelLayer(requireConfig(state).agentDir);
	return state.models;
}

/** Answers must arrive during the emit; a late `contribute` throws, like a capability used after its call ended. */
function requestContributions(pi: ExtensionAPI): unknown[] {
	const items: unknown[] = [];
	const open = { value: true };
	const request: ContributeRequest = {
		v: 1,
		contribute: (entries) => {
			if (!open.value)
				throw new Error(`${CONTRIBUTE_CHANNEL}: contribution arrived after the request completed`);
			items.push(...entries);
		},
	};
	pi.events.emit(CONTRIBUTE_CHANNEL, request);
	open.value = false;
	return items;
}

/**
 * Everything Pi has loaded right now, classified: declared → override → Jev (D2, only with the user's key)
 * → rule → fallback, each with the summary model's brief when one is stored (D3).
 */
async function collectEntries(
	pi: ExtensionAPI,
	state: RouterState,
	skills: readonly Skill[],
	registry: ModelRegistry,
): Promise<{ entries: IndexedEntry[]; startBriefs: () => void }> {
	const config = requireConfig(state);
	const own = skills.filter((skill) => skill.name !== DIRECTORY_SKILL);
	const raw = [
		...skillEntries(own),
		...toolEntries(pi.getAllTools(), new Set([LOAD_TOOL])),
		...connectorEntries(requestContributions(pi).filter(isContributedEntry)),
	];
	const models = requireModels(state);
	models.current = { registry, settings: resolveModelSettings(pi, config.models) };
	const hints = await modelHints(models, raw, config.overrides, config.agentDir);
	const markDirty = () => {
		state.dirty = true;
	};
	return {
		entries: raw.map((entry) => classifyEntry(entry, config.overrides, hints.get(entry.key))),
		startBriefs: () => startBriefFill(models, raw, hints, markDirty),
	};
}

/**
 * Rebuilds when marked dirty (session boundary, poll hit) or forced. Unchanged fingerprints skip the write,
 * so a quiet session never touches the index after its first turn.
 */
export async function refreshIndex(
	pi: ExtensionAPI,
	state: RouterState,
	skills: readonly Skill[],
	registry: ModelRegistry,
	force = false,
): Promise<IndexChange | undefined> {
	if (!state.dirty && !force) return undefined;
	const config = requireConfig(state);
	const { entries, startBriefs } = await collectEntries(pi, state, skills, registry);
	const fingerprint = indexFingerprint(entries);
	state.entries = entries;
	state.dirty = false;
	startBriefs();
	if (!force && fingerprint === state.fingerprint) return undefined;
	const { change } = await persistIndex(config.indexDir, entries);
	state.fingerprint = fingerprint;
	return change;
}

/** The level-0 directory, injected as a skill so it sits in `<available_skills>` with a stable description. */
function directorySkill(state: RouterState): Skill {
	const filePath = directorySkillFile(requireConfig(state).indexDir);
	return {
		name: DIRECTORY_SKILL,
		description: directoryDescription(state.entries),
		filePath,
		baseDir: dirname(filePath),
		sourceInfo: { path: filePath, source: "drone-harness", scope: "temporary", origin: "top-level" },
		disableModelInvocation: false,
	};
}

/** Skills whose frontmatter sets `metadata.pin: true`; they stay at level 0 like resident skills. */
export function pinnedSkillNames(state: RouterState): Set<string> {
	return new Set(
		state.entries.filter((entry) => entry.kind === "skill" && entry.pinned).map((entry) => entry.name),
	);
}

/** Diagnostics not yet shown in this session; marks them shown. */
export function newDiagnostics(state: RouterState): string[] {
	const fresh = diagnosticLines(state.entries).filter((line) => !state.warned.has(line));
	for (const line of fresh) state.warned.add(line);
	return fresh;
}

/** Resident skills, skills of expanded domains and skills named this turn; everything else stays loaded but unlisted. */
export function visibleSkills(
	skills: readonly Skill[],
	state: RouterState,
	keep: { resident: ReadonlySet<string>; domains: ReadonlySet<string>; named: ReadonlySet<string> },
): Skill[] {
	const domainOf = new Map(
		state.entries.filter((entry) => entry.kind === "skill").map((entry) => [entry.name, entry.domain]),
	);
	const listed = skills.filter((skill) => {
		if (skill.name === DIRECTORY_SKILL) return false;
		if (keep.resident.has(skill.name) || keep.named.has(skill.name)) return true;
		const domain = domainOf.get(skill.name);
		return domain !== undefined && keep.domains.has(domain);
	});
	return [directorySkill(state), ...listed];
}

export function formatChange(change: IndexChange | undefined): string {
	if (!change) return "能力索引没有变化。";
	const sources = Object.entries(change.sources)
		.map(([source, count]) => `${source} ${count}`)
		.join("，");
	return `能力索引已重建：新增 ${change.added}，变更 ${change.changed}，删除 ${change.removed}；归类来源：${sources || "无"}。`;
}
