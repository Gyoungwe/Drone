import { isAbsolute, join } from "node:path";

export { parseJsonObject, stripBom } from "./json-utils.ts";

export function channelConfigFile(dir: string) {
	return join(dir, "drone", "channel.json");
}
export function evapConfigFile(dir: string) {
	return join(dir, "drone", "evaporation.json");
}

export interface WorkspaceProjectEntry {
	roots: string[];
	allowed: string[];
}

export interface WorkspacesConfig {
	version: 1;
	projects: Record<string, WorkspaceProjectEntry>;
}

export function emptyWorkspaces(): WorkspacesConfig {
	return { version: 1, projects: {} };
}

function parseEntry(raw: unknown): WorkspaceProjectEntry | null {
	if (typeof raw !== "object" || raw === null) return null;
	const input = raw as { roots?: unknown; allowed?: unknown };
	const roots = Array.isArray(input.roots)
		? input.roots.filter((r): r is string => typeof r === "string" && r.length > 0)
		: [];
	const allowed = Array.isArray(input.allowed)
		? input.allowed.filter((p): p is string => typeof p === "string" && p.length > 0)
		: [];
	return { roots, allowed };
}

export function parseWorkspaces(raw: unknown): WorkspacesConfig {
	const config = emptyWorkspaces();
	if (!record(raw)) throw new SyntaxError("Invalid workspaces");
	const projects = (raw as { projects?: unknown }).projects;
	if (!record(projects)) throw new SyntaxError("Invalid projects");
	for (const [root, entry] of Object.entries(projects as Record<string, unknown>)) {
		if (!isAbsolute(root)) continue;
		const parsed = parseEntry(entry);
		if (parsed) config.projects[root] = parsed;
	}
	return config;
}

export type ContextManagerMode = "evaporation" | "off";

export interface EvapTiers {
	snip: number;
	prune: number;
	summarize: number;
}

export interface EvapConfig {
	tiers: EvapTiers;
	budgetTokens: number;
	protectionTokens: number;
	headLines: number;
	tailLines: number;
	headTailThreshold: number;
	tier2Scope: "all" | "gt4k";
	trimAssistantText: boolean;
	protectedTools: string[];
}

export const DEFAULT_EVAP_CONFIG: EvapConfig = {
	tiers: { snip: 60, prune: 85, summarize: 95 },
	budgetTokens: 262144,
	protectionTokens: 8000,
	headLines: 15,
	tailLines: 25,
	headTailThreshold: 4096,
	tier2Scope: "all",
	trimAssistantText: false,
	protectedTools: ["todo"],
};

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
export function legacyEvap(settings: Record<string, unknown> | null | undefined) {
	const source = settings?.contextEvaporation;
	return record(source) ? source : {};
}
export const MIN_COMPACTION_MAX_TRIGGER_TOKENS = 32_000;
export const MAX_COMPACTION_MAX_TRIGGER_TOKENS = 2_000_000;

export function evapMode(source: Record<string, unknown>): ContextManagerMode {
	return source.enabled === false ? "off" : "evaporation";
}
export function evapModePatch(mode: ContextManagerMode) {
	return { enabled: mode === "evaporation" };
}
/**
 * Normalize user-configured compaction trigger cap:
 * - `null` / `undefined` / `0` -> `null` (auto: follow model's full contextWindow, no soft cap)
 * - safe integer in `[MIN_COMPACTION_MAX_TRIGGER_TOKENS, MAX_COMPACTION_MAX_TRIGGER_TOKENS]` -> number
 * - anything else -> `undefined` (invalid)
 */
export function normalizeCompactionMaxTriggerTokens(raw: unknown): number | null | undefined {
	if (raw === null || raw === undefined || raw === 0) return null;
	if (
		typeof raw === "number" &&
		Number.isSafeInteger(raw) &&
		raw >= MIN_COMPACTION_MAX_TRIGGER_TOKENS &&
		raw <= MAX_COMPACTION_MAX_TRIGGER_TOKENS
	) {
		return raw;
	}
	return undefined;
}
export function compactionMaxTriggerTokens(source: Record<string, unknown>): number | null {
	const normalized = normalizeCompactionMaxTriggerTokens(source.compactionMaxTriggerTokens);
	return normalized === undefined ? null : normalized;
}
export function compactionMaxTriggerTokensPatch(tokens: number | null) {
	return { compactionMaxTriggerTokens: tokens };
}
function numOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}
export function normalizeEvap(src: Record<string, unknown>): EvapConfig {
	const tiersSrc = record(src.tiers) ? src.tiers : {};
	const tiers = {
		snip: numOr(tiersSrc.snip, DEFAULT_EVAP_CONFIG.tiers.snip),
		prune: numOr(tiersSrc.prune, DEFAULT_EVAP_CONFIG.tiers.prune),
		summarize: numOr(tiersSrc.summarize, DEFAULT_EVAP_CONFIG.tiers.summarize),
	};
	const tier2Scope: "all" | "gt4k" =
		src.tier2Scope === "gt4k" ? "gt4k" : src.tier2Scope === "all" ? "all" : DEFAULT_EVAP_CONFIG.tier2Scope;
	const protectedTools = Array.isArray(src.protectedTools)
		? src.protectedTools.filter((t): t is string => typeof t === "string")
		: DEFAULT_EVAP_CONFIG.protectedTools;
	return {
		tiers,
		budgetTokens: numOr(src.budgetTokens, DEFAULT_EVAP_CONFIG.budgetTokens),
		protectionTokens: numOr(src.protectionTokens, DEFAULT_EVAP_CONFIG.protectionTokens),
		headLines: numOr(src.headLines, DEFAULT_EVAP_CONFIG.headLines),
		tailLines: numOr(src.tailLines, DEFAULT_EVAP_CONFIG.tailLines),
		headTailThreshold: numOr(src.headTailThreshold, DEFAULT_EVAP_CONFIG.headTailThreshold),
		tier2Scope,
		trimAssistantText: src.trimAssistantText === true,
		protectedTools,
	};
}
