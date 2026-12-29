import type { EvapConfig, HarnessConfigSnapshot, HarnessEffective } from "@gyoungwe/drone-contracts";
import { BUILTIN_HARNESS_EFFECTIVE } from "./schema.ts";
import { isDroneSafeMode } from "./sealed-json-store.ts";
import { configStore } from "./store.ts";

export interface TurnHarnessOverrideState {
	snapshot: HarnessConfigSnapshot | null;
	effective: HarnessEffective;
	effectiveHash: string;
}

const runtimeByPi = new WeakMap<object, TurnHarnessOverrideState>();

export function getTurnHarnessOverride(pi: object): TurnHarnessOverrideState {
	let state = runtimeByPi.get(pi);
	if (!state) {
		state = {
			snapshot: null,
			effective: BUILTIN_HARNESS_EFFECTIVE,
			effectiveHash: "",
		};
		runtimeByPi.set(pi, state);
	}
	return state;
}

export function resetTurnHarnessOverride(pi: object): void {
	runtimeByPi.delete(pi);
}

/**
 * Refresh the effective harness override strictly at the `before_agent_start` turn boundary.
 * Never mutates an in-flight turn's snapshot, preserving Prompt Cache stability.
 */
export function refreshTurnHarnessOverride(
	pi: object,
	agentDir: string,
	projectCwd?: string,
): HarnessConfigSnapshot {
	const snapshot = configStore(agentDir, projectCwd).get();
	if (isDroneSafeMode()) {
		resetTurnHarnessOverride(pi);
		return {
			...snapshot,
			effective: BUILTIN_HARNESS_EFFECTIVE,
			effectiveHash: "",
			provenance: {},
			diffs: [],
		};
	}
	const state = getTurnHarnessOverride(pi);
	if (state.effectiveHash !== snapshot.effectiveHash || !state.snapshot) {
		state.snapshot = snapshot;
		state.effective = snapshot.effective;
		state.effectiveHash = snapshot.effectiveHash;
	}
	return snapshot;
}

export function renderCustomPromptAppendix(effective: HarnessEffective): string {
	const blocks: string[] = [];
	const enabledFragments = effective.promptFragments.filter((item) => item.enabled && item.content.trim());
	if (enabledFragments.length > 0) {
		const body = enabledFragments
			.map((item) => `### ${item.title || item.id}\n${item.content.trim()}`)
			.join("\n\n");
		blocks.push(`## Custom Harness Prompt Fragments\n${body}`);
	}
	const style = effective.deliveryStyle;
	const styleLines: string[] = [];
	if (style.verbosity !== BUILTIN_HARNESS_EFFECTIVE.deliveryStyle.verbosity) {
		styleLines.push(`- Verbosity: ${style.verbosity}`);
	}
	if (style.language !== BUILTIN_HARNESS_EFFECTIVE.deliveryStyle.language) {
		styleLines.push(`- Preferred response language: ${style.language}`);
	}
	if (style.includeEvidenceSummary !== BUILTIN_HARNESS_EFFECTIVE.deliveryStyle.includeEvidenceSummary) {
		styleLines.push(`- Include evidence summary: ${style.includeEvidenceSummary ? "yes" : "no"}`);
	}
	if (style.customNote.trim()) {
		styleLines.push(`- Delivery note: ${style.customNote.trim()}`);
	}
	if (styleLines.length > 0) {
		blocks.push(`## Custom Delivery Style\n${styleLines.join("\n")}`);
	}
	return blocks.join("\n\n");
}

export function matchCustomDomainAliases(
	prompt: string,
	domainAliases: Readonly<Record<string, readonly string[]>>,
): string[] {
	const lowered = prompt.toLowerCase();
	const matched: string[] = [];
	for (const [domainId, aliases] of Object.entries(domainAliases)) {
		if (aliases.some((alias) => alias.trim().length > 0 && lowered.includes(alias.trim().toLowerCase()))) {
			matched.push(domainId);
		}
	}
	return matched;
}

export function applyCustomEvapFromSnapshot(base: EvapConfig, snapshot: HarnessConfigSnapshot): EvapConfig {
	if (isDroneSafeMode()) return base;
	const evap = snapshot.effective.evaporation;
	const prov = snapshot.provenance;
	const has = (key: keyof HarnessEffective["evaporation"]) => {
		const entry = prov[`evaporation.${key}`];
		return entry !== undefined && (entry.source !== "builtin" || entry.clamped === true);
	};
	const snip = has("snipThreshold") ? evap.snipThreshold : base.tiers.snip;
	const prune = Math.max(snip, has("pruneThreshold") ? evap.pruneThreshold : base.tiers.prune);
	const summarize = Math.max(
		prune,
		has("summarizeThreshold") ? evap.summarizeThreshold : base.tiers.summarize,
	);
	const budgetTokens = has("budgetTokens") ? evap.budgetTokens : base.budgetTokens;
	const protectionTokens = Math.min(
		has("protectedTokens") ? evap.protectedTokens : base.protectionTokens,
		Math.floor(budgetTokens / 2),
	);
	return {
		...base,
		tiers: { snip, prune, summarize },
		headLines: has("protectedHeadLines") ? evap.protectedHeadLines : base.headLines,
		tailLines: has("protectedTailLines") ? evap.protectedTailLines : base.tailLines,
		budgetTokens,
		protectionTokens,
	};
}

export function applyCustomEvapOverride(base: EvapConfig, agentDir: string, projectCwd?: string): EvapConfig {
	if (isDroneSafeMode()) return base;
	let snapshot: HarnessConfigSnapshot;
	try {
		snapshot = configStore(agentDir, projectCwd).get();
	} catch {
		return base;
	}
	return applyCustomEvapFromSnapshot(base, snapshot);
}
