import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { EVAP_BATCH_ENTRY } from "@gyoungwe/drone-contracts";
import { type BoundaryEvapOptions, evaporateBoundaryToolResults } from "../compaction/boundary-evap.ts";
import { isStatelessLargeWindowModel } from "../compaction/soft-cap.ts";
import {
	getBudgetCoordinator,
	mergeBudgetMaxTrigger,
	sampleContextBudget,
} from "../context-budget/sampler.ts";
import { getTurnHarnessOverride } from "../custom-override/runtime.ts";
import { readContextManagerMode, readEvapConfig } from "./config.ts";
import { evaporateWire } from "./evaporate.ts";
import { createEvapState, type EvapConfig, type EvapState, type EvapWireMessage } from "./types.ts";

export { EVAP_BATCH_ENTRY } from "@gyoungwe/drone-contracts";
export const CONTEXT_EVICTED_EVENT = "pi-core:host.context-evicted" as const;
export const RESEARCH_CONTEXT_EVICTED_EVENT = "pi-research:host.context-evicted" as const;
export const KNOWLEDGE_CONTEXT_EVICTED_EVENT = "pi-knowledge:host.context-evicted" as const;

export interface EvapExtensionOptions {
	agentDir?: string;
	isEnabled?: () => boolean;
	getConfig?: (cwd?: string) => EvapConfig;
	getMaxTriggerTokens?: () => number | null | undefined;
	/** Enable safe compaction-boundary evaporation on stateless large-window models when continuous evap is off (default true). */
	boundaryEvaporation?: boolean;
	boundaryEvapOptions?: BoundaryEvapOptions;
}

interface EvapHookRuntime {
	currentSessionId: string;
	active: boolean;
	boundaryArmed: boolean;
	state: EvapState;
	lockTail: Promise<unknown>;
}

function withSerialLock<T>(rt: EvapHookRuntime, fn: () => Promise<T>): Promise<T> {
	const run = rt.lockTail.then(fn, fn);
	rt.lockTail = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

function emitEvictedToolCallIds(pi: ExtensionAPI, sessionId: string, toolCallIds: readonly string[]): void {
	if (toolCallIds.length === 0) return;
	const bounded = toolCallIds.slice(0, 64);
	pi.events.emit(CONTEXT_EVICTED_EVENT, { v: 1, sessionId, toolCallIds: bounded });
	pi.events.emit(RESEARCH_CONTEXT_EVICTED_EVENT, { v: 1, sessionId, toolCallIds: bounded });
	pi.events.emit(KNOWLEDGE_CONTEXT_EVICTED_EVENT, { v: 1, sessionId, toolCallIds: bounded });
}

function emitEvapOutcomes(
	pi: ExtensionAPI,
	sessionId: string,
	wire: EvapWireMessage[],
	result: ReturnType<typeof evaporateWire>,
): void {
	if (result.batch.snipped + result.batch.pruned <= 0) return;
	getBudgetCoordinator(pi).recordEvapBatch(sessionId, result.batch.savedEstTokens, result.batch.tier);
	pi.appendEntry(EVAP_BATCH_ENTRY, result.batch);
	const evicted = result.messages
		.filter(
			(message, index) =>
				message.role === "toolResult" && JSON.stringify(message) !== JSON.stringify(wire[index]),
		)
		.map((message) => (message as unknown as { toolCallId?: string }).toolCallId)
		.filter((id): id is string => typeof id === "string" && id.length > 0);
	emitEvictedToolCallIds(pi, sessionId, evicted);
}

function runBoundaryOnlyEvaporation(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	wire: EvapWireMessage[],
	boundaryArmed: boolean,
	boundaryOpts: BoundaryEvapOptions | undefined,
	getMaxTriggerTokens?: () => number | null | undefined,
): EvapWireMessage[] | undefined {
	const model = ctx.model as
		| { provider?: string; id?: string; api?: string; contextWindow?: number }
		| undefined;
	const snapshot = sampleContextBudget(ctx, {
		mode: "off",
		budget: mergeBudgetMaxTrigger(undefined, getMaxTriggerTokens),
	});
	if (
		!isStatelessLargeWindowModel(snapshot.rawContextWindow, {
			provider: model?.provider,
			modelId: model?.id,
			api: model?.api,
		})
	) {
		return undefined;
	}
	const atCompactionBoundary =
		boundaryArmed ||
		(snapshot.effectiveUsageTokens !== null &&
			Number.isFinite(snapshot.triggerTokens) &&
			snapshot.effectiveUsageTokens >= snapshot.triggerTokens);
	if (!atCompactionBoundary) return undefined;

	const res = evaporateBoundaryToolResults(wire, boundaryOpts);
	if (res.evictedCount === 0) return undefined;
	const sessionId = snapshot.sessionId || ctx.sessionManager?.getSessionId?.() || "";
	const usagePct = snapshot.usageRatio !== null ? Math.round(snapshot.usageRatio * 1000) / 10 : 100;
	if (sessionId) getBudgetCoordinator(pi).recordEvapBatch(sessionId, res.savedEstTokens, 1);
	pi.appendEntry(EVAP_BATCH_ENTRY, {
		tier: 1,
		usagePct,
		wireEstTokens: Math.ceil(res.boundedChars / 4),
		snipped: res.evictedCount,
		pruned: 0,
		savedEstTokens: res.savedEstTokens,
		cacheHits: 0,
		mapSize: res.evictedCount,
	});
	if (sessionId) emitEvictedToolCallIds(pi, sessionId, res.evictedToolCallIds);
	return res.messages;
}

function handleEvapContextEvent(
	pi: ExtensionAPI,
	rt: EvapHookRuntime,
	wire: EvapWireMessage[],
	ctx: ExtensionContext,
	enabled: () => boolean,
	getConfig: (cwd?: string) => EvapConfig,
	options: EvapExtensionOptions,
): Promise<{ messages: EvapWireMessage[] } | undefined> | { messages: EvapWireMessage[] } | undefined {
	if (!rt.active || !enabled()) {
		if (rt.currentSessionId) getBudgetCoordinator(pi).clear(rt.currentSessionId);
		const armed = rt.boundaryArmed;
		rt.boundaryArmed = false;
		if (options.boundaryEvaporation === false) return undefined;
		const trimmed = runBoundaryOnlyEvaporation(
			pi,
			ctx,
			wire,
			armed,
			options.boundaryEvapOptions,
			options.getMaxTriggerTokens,
		);
		return trimmed ? { messages: trimmed } : undefined;
	}
	const sessionId = rt.currentSessionId;
	let config: EvapConfig;
	try {
		config = getConfig(ctx.cwd);
		if (ctx.sessionManager.getSessionId() !== sessionId) return undefined;
	} catch {
		return undefined;
	}
	getBudgetCoordinator(pi).setEvapSession(sessionId, { mode: "evaporation", config });
	const snapshot = sampleContextBudget(ctx, {
		mode: "evaporation",
		evapBudgetTokens: config.budgetTokens,
		budget: mergeBudgetMaxTrigger(undefined, options.getMaxTriggerTokens),
	});
	const windowTokens = snapshot.effectiveWindowTokens || config.budgetTokens;
	return withSerialLock(rt, async () => {
		if (!rt.active || !sessionId || sessionId !== rt.currentSessionId) return undefined;
		const result = evaporateWire(wire, rt.state, config, { windowTokens, usageTokens: snapshot.usageTokens });
		emitEvapOutcomes(pi, sessionId, wire, result);
		return result.messages === wire ? undefined : { messages: result.messages };
	}).catch(() => undefined);
}

export function registerEvapExtension(pi: ExtensionAPI, options: EvapExtensionOptions = {}): void {
	const resolveAgentDir = () => options.agentDir ?? getAgentDir();
	const enabled = options.isEnabled ?? (() => readContextManagerMode(resolveAgentDir()) === "evaporation");
	const getConfig =
		options.getConfig ??
		((cwd?: string) => readEvapConfig(resolveAgentDir(), cwd, getTurnHarnessOverride(pi).snapshot));
	const boundaryEnabled = options.boundaryEvaporation !== false;
	const rt: EvapHookRuntime = {
		currentSessionId: "",
		active: false,
		boundaryArmed: false,
		state: createEvapState(),
		lockTail: Promise.resolve(),
	};

	pi.on("session_start", async (_event, ctx) => {
		try {
			rt.active = enabled();
			rt.boundaryArmed = false;
			rt.state = createEvapState();
			rt.currentSessionId = rt.active ? ctx.sessionManager.getSessionId() : "";
			if (rt.active && rt.currentSessionId) {
				getBudgetCoordinator(pi).setEvapSession(rt.currentSessionId, {
					mode: "evaporation",
					config: getConfig(ctx.cwd),
				});
			}
		} catch {
			rt.active = false;
			rt.currentSessionId = "";
		}
	});
	pi.on("session_shutdown", () => {
		if (rt.currentSessionId) getBudgetCoordinator(pi).clear(rt.currentSessionId);
		rt.active = false;
		rt.boundaryArmed = false;
		rt.currentSessionId = "";
		rt.state = createEvapState();
	});
	pi.on("agent_start", () => {
		rt.boundaryArmed = false;
	});
	pi.on("model_select", () => {
		rt.boundaryArmed = false;
	});
	pi.on("session_before_compact", () => {
		if (!rt.active && boundaryEnabled) rt.boundaryArmed = true;
		return undefined;
	});
	pi.on("session_compact_failed", () => {
		rt.boundaryArmed = false;
	});
	pi.on("session_compact", async () => {
		rt.boundaryArmed = false;
		if (rt.active) rt.state = createEvapState();
	});
	pi.on(
		"context",
		(event, ctx) =>
			handleEvapContextEvent(
				pi,
				rt,
				event.messages as unknown as EvapWireMessage[],
				ctx,
				enabled,
				getConfig,
				options,
			) as Promise<{ messages: typeof event.messages } | undefined>,
	);
}
