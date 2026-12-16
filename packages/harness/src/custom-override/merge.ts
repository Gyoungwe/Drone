import type {
	HarnessConfigDiff,
	HarnessConfigProvenance,
	HarnessEffective,
	HarnessEvaporationKey,
	HarnessOverridePayload,
	HarnessPromptFragment,
} from "@gyoungwe/drone-contracts";
import {
	BUILTIN_HARNESS_EFFECTIVE,
	canonicalDigest,
	EVAPORATION_BOUNDS,
	MAX_PROMPT_FRAGMENTS,
} from "./schema.ts";

function mergePromptFragments(
	base: readonly HarnessPromptFragment[] | undefined,
	patch: readonly HarnessPromptFragment[] | undefined,
): HarnessPromptFragment[] | undefined {
	if (patch === undefined) return base ? base.map((item) => ({ ...item })) : undefined;
	if (!base || base.length === 0) return patch.map((item) => ({ ...item }));
	const byId = new Map<string, HarnessPromptFragment>();
	for (const item of base) byId.set(item.id, { ...item });
	for (const item of patch) byId.set(item.id, { ...item });
	return [...byId.values()].slice(0, MAX_PROMPT_FRAGMENTS);
}

/** Merge a patch payload onto a base override layer (single-layer edit replaces promptFragments). */
export function mergeOverridePatch(
	base: HarnessOverridePayload,
	patch: HarnessOverridePayload,
): HarnessOverridePayload {
	const result: HarnessOverridePayload = { ...base, ...patch };
	if (patch.deliveryStyle) {
		result.deliveryStyle = { ...base.deliveryStyle, ...patch.deliveryStyle };
	}
	if (patch.domainAliases) {
		result.domainAliases = { ...base.domainAliases, ...patch.domainAliases };
	}
	if (patch.evaporation) {
		result.evaporation = { ...base.evaporation, ...patch.evaporation };
	}
	return result;
}

/** Merge two layers across scope boundaries (L0 -> L1 -> L2). */
function mergeAcrossLayers(
	lower: HarnessOverridePayload,
	upper: HarnessOverridePayload,
): HarnessOverridePayload {
	const result = mergeOverridePatch(lower, upper);
	const mergedFragments = mergePromptFragments(lower.promptFragments, upper.promptFragments);
	if (mergedFragments !== undefined) result.promptFragments = mergedFragments;
	return result;
}

function hasLayerLeaf(layer: HarnessOverridePayload, section: keyof HarnessEffective, key?: string): boolean {
	const sectionValue = layer[section];
	if (sectionValue === undefined) return false;
	if (!key) return true;
	return Object.hasOwn(sectionValue, key);
}

export interface InvariantMergeResult {
	effective: HarnessEffective;
	provenance: Record<string, HarnessConfigProvenance>;
	diffs: HarnessConfigDiff[];
	effectiveHash: string;
	clampWarnings: string[];
}

const ORDERED_EVAP_KEYS: HarnessEvaporationKey[] = [
	"snipThreshold",
	"pruneThreshold",
	"summarizeThreshold",
	"protectedHeadLines",
	"protectedTailLines",
	"budgetTokens",
	"protectedTokens",
];

function sanitizeEvapValue(key: HarnessEvaporationKey, raw: unknown): number {
	const { min, max } = EVAPORATION_BOUNDS[key];
	if (typeof raw !== "number" || Number.isNaN(raw)) return BUILTIN_HARNESS_EFFECTIVE.evaporation[key];
	if (raw === Number.POSITIVE_INFINITY) return max;
	if (raw === Number.NEGATIVE_INFINITY) return min;
	return Math.max(min, Math.min(max, Math.trunc(raw)));
}

function clampEvaporationSection(
	evap: HarnessEffective["evaporation"],
	clampWarnings: string[],
	recordLeaf: (
		section: keyof HarnessEffective,
		key: string | undefined,
		before: unknown,
		after: unknown,
		clamped?: boolean,
	) => void,
): void {
	for (const key of ORDERED_EVAP_KEYS) {
		const raw = evap[key];
		let next = sanitizeEvapValue(key, raw);
		if (key === "pruneThreshold") next = Math.max(next, evap.snipThreshold);
		if (key === "summarizeThreshold") next = Math.max(next, evap.pruneThreshold);
		if (key === "protectedTokens") next = Math.min(next, Math.floor(evap.budgetTokens / 2));
		evap[key] = next;
		const clamped = !Object.is(raw, next);
		if (clamped) clampWarnings.push(`evaporation.${key}: clamped from ${String(raw)} to ${next}`);
		recordLeaf("evaporation", key, BUILTIN_HARNESS_EFFECTIVE.evaporation[key], next, clamped);
	}
}

export function enforceInvariants(
	globalOverride: HarnessOverridePayload,
	projectOverride: HarnessOverridePayload,
): InvariantMergeResult {
	const merged = mergeAcrossLayers(
		mergeAcrossLayers(BUILTIN_HARNESS_EFFECTIVE, globalOverride),
		projectOverride,
	) as HarnessEffective;
	const provenance: Record<string, HarnessConfigProvenance> = {};
	const diffs: HarnessConfigDiff[] = [];
	const clampWarnings: string[] = [];

	const recordLeaf = (
		section: keyof HarnessEffective,
		key: string | undefined,
		before: unknown,
		after: unknown,
		clamped = false,
	) => {
		const path = key ? `${section}.${key}` : section;
		const source = hasLayerLeaf(projectOverride, section, key)
			? "project"
			: hasLayerLeaf(globalOverride, section, key)
				? "global"
				: "builtin";
		provenance[path] = clamped ? { source, clamped: true } : { source };
		if (canonicalDigest(before) !== canonicalDigest(after)) {
			diffs.push({ path, before, after });
		}
	};

	recordLeaf("promptFragments", undefined, BUILTIN_HARNESS_EFFECTIVE.promptFragments, merged.promptFragments);
	for (const [key, value] of Object.entries(merged.deliveryStyle)) {
		const before = BUILTIN_HARNESS_EFFECTIVE.deliveryStyle[key as keyof HarnessEffective["deliveryStyle"]];
		recordLeaf("deliveryStyle", key, before, value);
	}
	for (const [domainId, aliases] of Object.entries(merged.domainAliases)) {
		recordLeaf("domainAliases", domainId, BUILTIN_HARNESS_EFFECTIVE.domainAliases[domainId] ?? [], aliases);
	}

	const evap = { ...merged.evaporation };
	merged.evaporation = evap;
	clampEvaporationSection(evap, clampWarnings, recordLeaf);

	return {
		effective: merged,
		provenance,
		diffs,
		effectiveHash: canonicalDigest(merged),
		clampWarnings,
	};
}

export function formatUnifiedOverrideDiff(
	label: string,
	before: HarnessOverridePayload,
	after: HarnessOverridePayload,
): { diffs: HarnessConfigDiff[]; unifiedDiff: string } {
	const beforeJson = JSON.stringify(before, null, 2).split("\n");
	const afterJson = JSON.stringify(after, null, 2).split("\n");
	const lines = [
		`--- a/${label}`,
		`+++ b/${label}`,
		...beforeJson.map((line) => `-${line}`),
		...afterJson.map((line) => `+${line}`),
	];
	const diffs: HarnessConfigDiff[] = [];
	const sections: (keyof HarnessEffective)[] = [
		"promptFragments",
		"domainAliases",
		"deliveryStyle",
		"evaporation",
	];
	for (const section of sections) {
		if (canonicalDigest(before[section]) !== canonicalDigest(after[section])) {
			diffs.push({ path: section, before: before[section], after: after[section] });
		}
	}
	return { diffs, unifiedDiff: lines.join("\n") };
}
