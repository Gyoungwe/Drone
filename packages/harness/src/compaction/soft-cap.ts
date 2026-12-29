import { MIN_COMPACTION_MAX_TRIGGER_TOKENS } from "@gyoungwe/drone-contracts";

export const DEFAULT_LARGE_WINDOW_THRESHOLD = 512_000;
export const DEFAULT_MAX_TRIGGER_TOKENS: number | null = null;
export const MIN_SOFT_CAP_TRIGGER_TOKENS = MIN_COMPACTION_MAX_TRIGGER_TOKENS;
export const DEFAULT_WARN_RATIO = 0.85;
export const DEFAULT_EMERGENCY_RATIO = 1.12;
export const COMPACTION_MAX_TRIGGER_ENV = "DRONE_COMPACTION_MAX_TRIGGER_TOKENS";

export interface CompactionSoftCapModelContext {
	provider?: string;
	modelId?: string;
	api?: string;
}

export interface CompactionSoftCapOptions {
	/** Optional user/runtime soft cap trigger threshold in tokens; null/undefined disables the soft cap. */
	maxTriggerTokens?: number | null;
	/** Context window threshold used to classify stateless large-window models (default 512_000). */
	largeWindowThreshold?: number;
	/** Optional per-provider or per-model ("provider/model", "model", or "provider") soft cap overrides. */
	providerMaxTriggerTokens?: Readonly<Record<string, number>>;
	/** Active model identity for resolving per-provider/model soft cap overrides. */
	model?: CompactionSoftCapModelContext;
	/** Optional env record (defaults to process.env) for DRONE_COMPACTION_MAX_TRIGGER_TOKENS. */
	env?: Readonly<Record<string, string | undefined>>;
}

export interface ResolvedCompactionSoftCap {
	readonly applied: boolean;
	readonly triggerTokens: number;
	readonly largeWindowThreshold: number;
	readonly source: "none" | "env" | "option" | "provider";
}

const DISABLE_ENV_VALUES = new Set(["0", "off", "false", "none"]);

type ParsedEnvSoftCap = { kind: "unset" } | { kind: "disable" } | { kind: "cap"; tokens: number };

function parsePositiveInt(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isSafeInteger(value) && value > 0 ? value : undefined;
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!/^[1-9]\d*$/.test(trimmed)) return undefined;
		const parsed = Number.parseInt(trimmed, 10);
		return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
	}
	return undefined;
}

function parseEnvSoftCap(raw: string | undefined): ParsedEnvSoftCap {
	if (typeof raw !== "string") return { kind: "unset" };
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return { kind: "unset" };
	if (DISABLE_ENV_VALUES.has(trimmed)) return { kind: "disable" };
	const parsed = parsePositiveInt(trimmed);
	return parsed !== undefined ? { kind: "cap", tokens: parsed } : { kind: "unset" };
}

function lookupProviderSoftCap(
	overrides: Readonly<Record<string, number>> | undefined,
	model: CompactionSoftCapModelContext | undefined,
): number | undefined {
	if (!overrides || !model) return undefined;
	const provider = model.provider?.trim().toLowerCase() ?? "";
	const modelId = model.modelId?.trim().toLowerCase() ?? "";
	const candidates = [provider && modelId ? `${provider}/${modelId}` : "", modelId, provider].filter(Boolean);
	if (candidates.length === 0) return undefined;

	const normalizedMap = new Map<string, number>();
	for (const [key, raw] of Object.entries(overrides)) {
		const parsed = parsePositiveInt(raw);
		if (parsed !== undefined) {
			normalizedMap.set(key.trim().toLowerCase(), parsed);
		}
	}
	for (const key of candidates) {
		const hit = normalizedMap.get(key);
		if (hit !== undefined) return hit;
	}
	return undefined;
}

function clampSoftCap(rawCap: number, contextWindow: number, minReserve: number): number {
	const maxSafeTrigger = Math.max(2, contextWindow - 2);
	const upperBound = Math.min(maxSafeTrigger, Math.max(2, contextWindow - minReserve));
	const lowerBound = Math.min(MIN_SOFT_CAP_TRIGGER_TOKENS, upperBound);
	return Math.min(upperBound, Math.max(lowerBound, Math.floor(rawCap)));
}

/**
 * Resolves an optional compaction soft cap for any context window.
 * Disabled by default so models follow their full context window unless explicitly configured via:
 * `DRONE_COMPACTION_MAX_TRIGGER_TOKENS` (positive int or 0/off/false/none to force-disable)
 * > per-provider/model overrides > user/runtime `maxTriggerTokens`.
 */
export function resolveCompactionSoftCap(
	contextWindow: number,
	rawTriggerTokens: number,
	minReserve: number,
	options: CompactionSoftCapOptions = {},
): ResolvedCompactionSoftCap {
	const largeWindowThreshold =
		parsePositiveInt(options.largeWindowThreshold) ?? DEFAULT_LARGE_WINDOW_THRESHOLD;
	const envRecord = options.env ?? process.env;
	const envCap = parseEnvSoftCap(envRecord[COMPACTION_MAX_TRIGGER_ENV]);

	if (envCap.kind === "disable") {
		return { applied: false, triggerTokens: rawTriggerTokens, largeWindowThreshold, source: "none" };
	}

	const providerCap = lookupProviderSoftCap(options.providerMaxTriggerTokens, options.model);
	const optionCap = parsePositiveInt(options.maxTriggerTokens);

	let candidate: number | undefined;
	let source: ResolvedCompactionSoftCap["source"] = "none";
	if (envCap.kind === "cap") {
		candidate = envCap.tokens;
		source = "env";
	} else if (providerCap !== undefined) {
		candidate = providerCap;
		source = "provider";
	} else if (optionCap !== undefined) {
		candidate = optionCap;
		source = "option";
	}

	if (candidate === undefined) {
		return { applied: false, triggerTokens: rawTriggerTokens, largeWindowThreshold, source: "none" };
	}

	const clampedCap = clampSoftCap(candidate, contextWindow, minReserve);
	if (clampedCap >= rawTriggerTokens) {
		return { applied: false, triggerTokens: rawTriggerTokens, largeWindowThreshold, source: "none" };
	}
	return { applied: true, triggerTokens: clampedCap, largeWindowThreshold, source };
}

/** Returns true for stateless large-window models (e.g. google-ai-ultra / google-interactions or >= 512K). */
export function isStatelessLargeWindowModel(
	contextWindow: number,
	model?: CompactionSoftCapModelContext,
	largeWindowThreshold = DEFAULT_LARGE_WINDOW_THRESHOLD,
): boolean {
	if (Number.isFinite(contextWindow) && contextWindow >= largeWindowThreshold) return true;
	const provider = model?.provider?.trim().toLowerCase() ?? "";
	const api = model?.api?.trim().toLowerCase() ?? "";
	return provider === "google-ai-ultra" || api === "google-interactions";
}
