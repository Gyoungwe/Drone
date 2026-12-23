import { dirname } from "node:path";
import type { ExtensionAPI, ModelRegistry, Skill } from "@earendil-works/pi-coding-agent";
import {
	collectModelHints,
	createModelLayer,
	type ModelLayer,
	startBriefFill,
	startDomainFill,
} from "../models/layer.ts";
import { type ModelSettings, resolveModelSettings } from "../models/settings.ts";
import { classifyEntry, diagnosticLines, type IndexedEntry } from "./classify.ts";
import { type RouterConfig, residentSkillNames } from "./config.ts";
import { connectorEntries, fingerprintOf, isContributedEntry, skillEntries, toolEntries } from "./entries.ts";
import {
	mcpConfigEntries,
	mcpConfigFingerprint,
	mergeMcpConfigEntries,
	pendingMcpEntries,
} from "./mcp-config-entries.ts";
import {
	DIRECTORY_SKILL,
	directoryDescription,
	estimateTokens,
	SKILL_BRIEF_CHAR_LIMIT,
	SKILL_CATALOG_TOKEN_BUDGET,
} from "./render.ts";
import {
	directorySkillFile,
	type IndexChange,
	indexFingerprint,
	persistIndex,
	projectIndexDir,
} from "./store.ts";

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
	/** Project cwd currently watched by `stopPolling`. */
	watchedCwd?: string;
	/** Created with the config at session_start. */
	models?: ModelLayer;
	/** Last project cwd indexed in this session, used to locate project-scoped capability-directory. */
	lastCwd?: string;
	/** Classifier identity the index was last built with; a change (e.g. host settings landing late) rebuilds. */
	indexedJev?: string;
	/** Diagnostics already shown in this session, so each is warned about once. */
	warned: Set<string>;
	/** Pending namespace `ready` promises already wired to mark the index dirty when settled. */
	trackedPending?: WeakSet<Promise<unknown>>;
}

export function createRouterState(): RouterState {
	return { entries: [], dirty: true, warned: new Set() };
}

export function requireConfig(state: RouterState): RouterConfig {
	if (!state.config) throw new Error("drone-harness router used before session_start resolved its config");
	return state.config;
}

function requireModels(state: RouterState): ModelLayer {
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
	settings: ModelSettings,
	cacheOnlyDomains: boolean,
	cwd?: string,
): Promise<{
	entries: IndexedEntry[];
	startBriefs: () => void;
	startDomains: () => void;
	classifierCompleted: boolean;
}> {
	const config = requireConfig(state);
	const own = skills.filter((skill) => skill.name !== DIRECTORY_SKILL);
	const markDirty = () => {
		state.dirty = true;
	};
	const pendingNamespaces = pi.getPendingNamespaces?.() ?? [];
	const tracked = state.trackedPending ?? new WeakSet<Promise<unknown>>();
	state.trackedPending = tracked;
	for (const { ready } of pendingNamespaces) {
		if (!tracked.has(ready)) {
			tracked.add(ready);
			ready.then(markDirty, markDirty);
		}
	}
	const raw = [
		...skillEntries(own),
		...mergeMcpConfigEntries(
			toolEntries(pi.getAllTools(), new Set([LOAD_TOOL])),
			mcpConfigEntries(config.agentDir, cwd),
			pendingMcpEntries(pendingNamespaces),
		),
		...connectorEntries(requestContributions(pi).filter(isContributedEntry)),
	];
	const models = requireModels(state);
	models.current = { registry, settings };
	const { hints, classifierCompleted, pendingDomainEntries } = await collectModelHints(
		models,
		raw,
		config.overrides,
		config.agentDir,
		{ cacheOnlyDomains },
	);
	return {
		entries: raw.map((entry) => classifyEntry(entry, config.overrides, hints.get(entry.key))),
		startBriefs: () => startBriefFill(models, raw, hints, markDirty),
		startDomains: () => startDomainFill(models, pendingDomainEntries, config.agentDir, markDirty),
		classifierCompleted,
	};
}

/** Which classifier (if any) catalog classification would use; "" when off. */
function indexJevKey(settings: ModelSettings): string {
	const jev = settings.jev;
	return jev && jev.catalogClassify !== false ? `${jev.provider}/${jev.resolvedModel ?? jev.model}` : "";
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
	cwd?: string,
): Promise<IndexChange | undefined> {
	const config = requireConfig(state);
	const settings = resolveModelSettings(pi, config.models);
	const jevKey = indexJevKey(settings);
	const prevCwd = state.lastCwd;
	const cwdChanged = Boolean(cwd && cwd !== prevCwd);
	if (!state.dirty && !force && !cwdChanged && jevKey === state.indexedJev) return undefined;
	const { entries, startBriefs, startDomains, classifierCompleted } = await collectEntries(
		pi,
		state,
		skills,
		registry,
		settings,
		!force,
		cwd,
	);
	if (classifierCompleted) state.indexedJev = jevKey;
	else if (state.indexedJev === jevKey) state.indexedJev = undefined;
	const fingerprint = fingerprintOf([indexFingerprint(entries), mcpConfigFingerprint(config.agentDir, cwd)]);
	state.entries = entries;
	if (cwd) state.lastCwd = cwd;
	state.dirty = false;
	startBriefs();
	startDomains();
	if (!force && !cwdChanged && fingerprint === state.fingerprint) return undefined;
	const { change } = await persistIndex(config.indexDir, entries, cwd ? { cwd } : undefined);
	state.fingerprint = fingerprint;
	return change;
}

/** The level-0 directory, injected as a skill so it sits in `<available_skills>` with a stable description. */
function directorySkill(state: RouterState, provider?: string): Skill {
	const indexDir = requireConfig(state).indexDir;
	const hasProjectEntries = Boolean(state.lastCwd) && state.entries.some((e) => e.scope === "project");
	const dir = hasProjectEntries && state.lastCwd ? projectIndexDir(indexDir, state.lastCwd) : indexDir;
	const filePath = directorySkillFile(dir);
	return {
		name: DIRECTORY_SKILL,
		description: directoryDescription(state.entries, provider),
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

function compactSkill(skill: Skill): Skill {
	if (skill.description.length <= SKILL_BRIEF_CHAR_LIMIT) return skill;
	return { ...skill, description: `${skill.description.slice(0, SKILL_BRIEF_CHAR_LIMIT - 1)}…` };
}

/**
 * Resident skills, explicitly unlocked Top 2-3 skills, and skills named this turn; everything else
 * stays loaded but unlisted. Enforces the 1,200-token resident catalog budget.
 */
export function visibleSkills(
	skills: readonly Skill[],
	state: RouterState,
	keep: {
		resident: ReadonlySet<string>;
		unlocked?: ReadonlySet<string>;
		domains?: ReadonlySet<string>;
		named: ReadonlySet<string>;
	},
	provider?: string,
): Skill[] {
	const unlocked = keep.unlocked ?? new Set<string>();
	const prioritized: Skill[] = [];
	const secondary: Skill[] = [];
	for (const skill of skills) {
		if (skill.name === DIRECTORY_SKILL) continue;
		if (keep.resident.has(skill.name) || keep.named.has(skill.name)) {
			prioritized.push(compactSkill(skill));
		} else if (unlocked.has(skill.name)) {
			secondary.push(compactSkill(skill));
		}
	}
	const dir = directorySkill(state, provider);
	const result: Skill[] = [dir];
	let usedTokens = estimateTokens(`${dir.name}: ${dir.description}`);
	for (const skill of [...prioritized, ...secondary]) {
		const cost = estimateTokens(`${skill.name}: ${skill.description}`);
		if (usedTokens + cost > SKILL_CATALOG_TOKEN_BUDGET) continue;
		result.push(skill);
		usedTokens += cost;
	}
	return result;
}

const EMPTY_SKILL_SET: ReadonlySet<string> = new Set();

export function visibleSkillsForTurn(
	skills: readonly Skill[],
	state: RouterState,
	keep: { unlocked: ReadonlySet<string>; domains: ReadonlySet<string>; named: ReadonlySet<string> },
	provider?: string,
): Skill[] {
	const resident = new Set([
		...residentSkillNames(skills.map((skill) => skill.name)),
		...pinnedSkillNames(state),
	]);
	return visibleSkills(skills, state, { ...keep, resident }, provider);
}

/** Stable Level-0 resident + pinned skills; never mutates `<available_skills>` on domain unlock. */
export function stableResidentSkills(
	skills: readonly Skill[],
	state: RouterState,
	provider?: string,
): Skill[] {
	return visibleSkillsForTurn(
		skills,
		state,
		{ unlocked: EMPTY_SKILL_SET, domains: EMPTY_SKILL_SET, named: EMPTY_SKILL_SET },
		provider,
	);
}

export function formatChange(change: IndexChange | undefined): string {
	if (!change) return "能力索引没有变化。";
	const sources = Object.entries(change.sources)
		.map(([source, count]) => `${source} ${count}`)
		.join("，");
	return `能力索引已重建：新增 ${change.added}，变更 ${change.changed}，删除 ${change.removed}；归类来源：${sources || "无"}。`;
}
