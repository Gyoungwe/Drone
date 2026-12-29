import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ContextManagerMode, EvapConfig } from "@gyoungwe/drone-contracts";
import { type CompactionBudgetOptions, computePercentageCompactionBudget } from "../compaction/budget.ts";
import type { CompactionSoftCapModelContext } from "../compaction/soft-cap.ts";

const PRUNE_HEADROOM_PCT = 5;

export type ContextBudgetWarningLevel = "normal" | "warn" | "compact" | "emergency";

export interface ContextBudgetSnapshot {
	readonly sessionId: string;
	readonly modelKey: string;
	readonly modelProvider: string;
	readonly modelId: string;
	readonly rawContextWindow: number;
	readonly effectiveWindowTokens: number;
	readonly effectiveBudget: number;
	readonly triggerTokens: number;
	readonly warnTokens: number;
	readonly emergencyTokens: number;
	readonly softCapApplied: boolean;
	readonly usageTokens: number | null;
	readonly effectiveUsageTokens: number | null;
	readonly usageRatio: number | null;
	readonly warningLevel: ContextBudgetWarningLevel;
	readonly mode: ContextManagerMode;
}

export interface CoordinatedThresholds {
	readonly valid: boolean;
	readonly snipPct: number;
	readonly prunePct: number;
	readonly compactionTriggerTokens: number;
	readonly warnTokens: number;
	readonly emergencyTokens: number;
	readonly reserveTokens: number;
	readonly effectiveBudget: number;
	readonly softCapApplied: boolean;
}

export interface SampleContextBudgetOptions {
	mode?: ContextManagerMode;
	evapBudgetTokens?: number;
	recentEvapSavedTokens?: number;
	budget?: CompactionBudgetOptions;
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

export function mergeBudgetMaxTrigger(
	budget: CompactionBudgetOptions | undefined,
	getMaxTriggerTokens: (() => number | null | undefined) | undefined,
): CompactionBudgetOptions | undefined {
	if (!getMaxTriggerTokens || budget?.maxTriggerTokens !== undefined) return budget;
	try {
		const dynamicCap = getMaxTriggerTokens();
		return dynamicCap !== undefined ? { ...budget, maxTriggerTokens: dynamicCap } : budget;
	} catch {
		return budget;
	}
}

function modelContextOf(ctx: ExtensionContext): CompactionSoftCapModelContext | undefined {
	if (!ctx.model) return undefined;
	const modelRecord = ctx.model as { provider?: string; id?: string; api?: string };
	return {
		provider: modelRecord.provider,
		modelId: modelRecord.id,
		api: modelRecord.api,
	};
}

function positiveInt(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function resolveWarningLevel(
	usageTokens: number | null,
	warnTokens: number,
	triggerTokens: number,
	emergencyTokens: number,
	valid: boolean,
): ContextBudgetWarningLevel {
	if (!valid || usageTokens === null) return "normal";
	if (usageTokens >= emergencyTokens) return "emergency";
	if (usageTokens >= triggerTokens) return "compact";
	if (usageTokens >= warnTokens) return "warn";
	return "normal";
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
	const model = modelContextOf(ctx);
	const budget = computePercentageCompactionBudget(rawContextWindow, {
		...opts.budget,
		model: opts.budget?.model ?? model,
	});
	const effectiveBudget = budget.valid ? budget.effectiveBudgetTokens : rawContextWindow;
	const effectiveWindowTokens = effectiveBudget;
	const saved = positiveInt(opts.recentEvapSavedTokens);
	const effectiveUsageTokens = usageTokens === null ? null : Math.max(0, usageTokens - saved);
	const usageRatio =
		effectiveUsageTokens !== null && effectiveWindowTokens > 0
			? effectiveUsageTokens / effectiveWindowTokens
			: null;
	const warningLevel = resolveWarningLevel(
		effectiveUsageTokens,
		budget.warnTokens,
		budget.triggerTokens,
		budget.emergencyTokens,
		budget.valid,
	);
	return {
		sessionId: ctx.sessionManager?.getSessionId?.() ?? "",
		modelKey: modelKeyOf(ctx),
		modelProvider: model?.provider ?? "",
		modelId: model?.modelId ?? "",
		rawContextWindow,
		effectiveWindowTokens,
		effectiveBudget,
		triggerTokens: budget.triggerTokens,
		warnTokens: budget.warnTokens,
		emergencyTokens: budget.emergencyTokens,
		softCapApplied: budget.softCapApplied,
		usageTokens,
		effectiveUsageTokens,
		usageRatio,
		warningLevel,
		mode,
	};
}

export function resolveCoordinatedThresholds(
	snapshot: ContextBudgetSnapshot,
	evapConfig: EvapConfig,
	compactionOpts?: CompactionBudgetOptions,
): CoordinatedThresholds {
	const { snip: snipPct, prune: prunePct, summarize } = evapConfig.tiers;
	const model: CompactionSoftCapModelContext | undefined =
		snapshot.modelProvider || snapshot.modelId
			? { provider: snapshot.modelProvider, modelId: snapshot.modelId }
			: undefined;
	const base = computePercentageCompactionBudget(
		snapshot.rawContextWindow || snapshot.effectiveWindowTokens,
		{
			...compactionOpts,
			model: compactionOpts?.model ?? model,
		},
	);
	const floorPct = Math.min(summarize, prunePct + PRUNE_HEADROOM_PCT);
	// Never let evaporation mode override a large-window performance-knee soft cap back to 90% of 1M.
	const shouldYield =
		base.valid &&
		!base.softCapApplied &&
		snapshot.mode === "evaporation" &&
		floorPct > base.triggerRatio * 100;
	const compactionTriggerTokens = shouldYield
		? Math.min(
				base.contextWindow - 2,
				Math.max(2, Math.round((base.contextWindow * Math.min(99, floorPct)) / 100)),
			)
		: base.triggerTokens;
	const reserveTokens = shouldYield
		? Math.max(1, base.contextWindow - compactionTriggerTokens)
		: base.reserveTokens;
	const warnTokens = shouldYield
		? Math.max(1, Math.min(compactionTriggerTokens - 1, Math.round(compactionTriggerTokens * 0.85)))
		: base.warnTokens;
	const emergencyTokens = shouldYield
		? Math.min(
				base.contextWindow - 1,
				Math.max(compactionTriggerTokens + 1, Math.round(compactionTriggerTokens + reserveTokens * 0.5)),
			)
		: base.emergencyTokens;
	return {
		valid: base.valid,
		snipPct,
		prunePct,
		compactionTriggerTokens,
		warnTokens,
		emergencyTokens,
		reserveTokens,
		effectiveBudget: base.effectiveBudgetTokens,
		softCapApplied: base.softCapApplied,
	};
}
