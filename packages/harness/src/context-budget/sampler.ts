import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ContextManagerMode, DEFAULT_EVAP_CONFIG, type EvapConfig } from "@gyoungwe/drone-contracts";
import { type CompactionBudgetOptions, computePercentageCompactionBudget } from "../compaction/budget.ts";

const PRUNE_HEADROOM_PCT = 5;

export interface ContextBudgetSnapshot {
	readonly sessionId: string;
	readonly modelKey: string;
	readonly rawContextWindow: number;
	readonly effectiveWindowTokens: number;
	readonly usageTokens: number | null;
	readonly effectiveUsageTokens: number | null;
	readonly usageRatio: number | null;
	readonly mode: ContextManagerMode;
}

export interface CoordinatedThresholds {
	readonly valid: boolean;
	readonly snipPct: number;
	readonly prunePct: number;
	readonly compactionTriggerTokens: number;
	readonly reserveTokens: number;
}

export interface SampleContextBudgetOptions {
	mode?: ContextManagerMode;
	evapBudgetTokens?: number;
	recentEvapSavedTokens?: number;
}

export interface SharedBudgetCoordinator {
	setEvapSession(sessionId: string, session: { mode: ContextManagerMode; config: EvapConfig }): void;
	getEvapSession(sessionId: string): { mode: ContextManagerMode; config: EvapConfig } | undefined;
	recordEvapBatch(sessionId: string, savedEstTokens: number, tier: number): void;
	peekEvapSavings(sessionId: string): { savedEstTokens: number; tier: number } | undefined;
	consumeEvapSavings(sessionId: string): { savedEstTokens: number; tier: number } | undefined;
	clear(sessionId: string): void;
}

const coordinators = new WeakMap<object, SharedBudgetCoordinator>();

export function getBudgetCoordinator(pi: object): SharedBudgetCoordinator {
	const existing = coordinators.get(pi);
	if (existing) return existing;
	const sessions = new Map<string, { mode: ContextManagerMode; config: EvapConfig }>();
	const savings = new Map<string, { savedEstTokens: number; tier: number }>();
	const coordinator: SharedBudgetCoordinator = {
		setEvapSession: (id, session) => {
			if (id) sessions.set(id, session);
		},
		getEvapSession: (id) => (id ? sessions.get(id) : undefined),
		recordEvapBatch: (id, savedEstTokens, tier) => {
			if (id && Number.isFinite(savedEstTokens) && savedEstTokens > 0) {
				savings.set(id, { savedEstTokens, tier });
			}
		},
		peekEvapSavings: (id) => (id ? savings.get(id) : undefined),
		consumeEvapSavings: (id) => {
			if (!id) return undefined;
			const entry = savings.get(id);
			if (entry) savings.delete(id);
			return entry;
		},
		clear: (id) => {
			if (!id) return;
			sessions.delete(id);
			savings.delete(id);
		},
	};
	coordinators.set(pi, coordinator);
	return coordinator;
}

export function modelKeyOf(ctx: ExtensionContext): string {
	return ctx.model ? `${ctx.model.provider}/${ctx.model.id}:${ctx.model.contextWindow}` : "";
}

function positiveInt(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function sampleContextBudget(
	ctx: ExtensionContext,
	opts: SampleContextBudgetOptions = {},
): ContextBudgetSnapshot {
	const mode: ContextManagerMode = opts.mode ?? "off";
	let usage: { tokens?: unknown; contextWindow?: unknown } | undefined;
	try {
		usage = ctx.getContextUsage?.() ?? undefined;
	} catch {
		usage = undefined;
	}
	const raw = usage?.tokens;
	const usageTokens = typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
	const rawContextWindow = positiveInt(usage?.contextWindow) || positiveInt(ctx.model?.contextWindow);
	const budgetCap = positiveInt(opts.evapBudgetTokens) || DEFAULT_EVAP_CONFIG.budgetTokens;
	const effectiveWindowTokens =
		mode === "evaporation" && rawContextWindow > 0 ? Math.min(rawContextWindow, budgetCap) : rawContextWindow;
	const saved = positiveInt(opts.recentEvapSavedTokens);
	const effectiveUsageTokens = usageTokens === null ? null : Math.max(0, usageTokens - saved);
	const usageRatio =
		effectiveUsageTokens !== null && effectiveWindowTokens > 0
			? effectiveUsageTokens / effectiveWindowTokens
			: null;
	return {
		sessionId: ctx.sessionManager?.getSessionId?.() ?? "",
		modelKey: modelKeyOf(ctx),
		rawContextWindow,
		effectiveWindowTokens,
		usageTokens,
		effectiveUsageTokens,
		usageRatio,
		mode,
	};
}

export function resolveCoordinatedThresholds(
	snapshot: ContextBudgetSnapshot,
	evapConfig: EvapConfig,
	compactionOpts?: CompactionBudgetOptions,
): CoordinatedThresholds {
	const { snip: snipPct, prune: prunePct, summarize } = evapConfig.tiers;
	const base = computePercentageCompactionBudget(snapshot.effectiveWindowTokens, compactionOpts);
	const floorPct = Math.min(summarize, prunePct + PRUNE_HEADROOM_PCT);
	const shouldYield = base.valid && snapshot.mode === "evaporation" && floorPct > base.triggerRatio * 100;
	const compactionTriggerTokens = shouldYield
		? Math.min(
				base.contextWindow - 1,
				Math.max(1, Math.round((base.contextWindow * Math.min(99, floorPct)) / 100)),
			)
		: base.triggerTokens;
	const reserveTokens = shouldYield
		? Math.max(1, base.contextWindow - compactionTriggerTokens)
		: base.reserveTokens;
	return { valid: base.valid, snipPct, prunePct, compactionTriggerTokens, reserveTokens };
}
