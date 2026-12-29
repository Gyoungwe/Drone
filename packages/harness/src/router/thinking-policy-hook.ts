import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import {
	createFastModelGuidanceTracker,
	FAST_MODEL_GUIDANCE_ENTRY,
	type FastModelGuidanceOptions,
	type FastModelGuidancePayload,
	type FastModelGuidanceTracker,
} from "./fast-model-guidance.ts";
import {
	applyThinkingLevelToPayload,
	isPureLookupToolSet,
	recommendTurnThinkingLevel,
	resolveThinkingPolicyMode,
	type ThinkingPolicyDecision,
	type ThinkingPolicyLevel,
	type ThinkingPolicyMode,
} from "./thinking-policy.ts";

export interface ThinkingAndGuidanceHookOptions {
	mode?: ThinkingPolicyMode;
	userPinned?: boolean;
	env?: Readonly<Record<string, string | undefined>>;
	guidance?: FastModelGuidanceOptions;
	now?: () => number;
	onThinkingDecision?: (decision: ThinkingPolicyDecision) => void;
	onFastModelGuidance?: (payload: FastModelGuidancePayload) => void;
}

interface HookState {
	userPinned: boolean;
	activeModelKey: string;
	isInitialUserTurn: boolean;
	lastUserPrompt: string | undefined;
	previousTurnTools: string[];
	hasErrorRecovery: boolean;
	consecutiveReadOnlyToolTurns: number;
	turnStartMs: number | null;
	messageStartMs: number | null;
	firstUpdateMs: number | null;
}

function modelKeyOf(model: unknown): string {
	if (!model || typeof model !== "object") return "";
	const rec = model as { provider?: unknown; id?: unknown };
	const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
	const id = typeof rec.id === "string" ? rec.id.trim() : "";
	return provider || id ? `${provider}/${id}` : "";
}

function resolveWireThinkingLevel(model: unknown, level: ThinkingPolicyLevel): string {
	if (!model || typeof model !== "object") return level;
	const levelMap = (model as { thinkingLevelMap?: Record<string, unknown> }).thinkingLevelMap;
	const mapped = levelMap && typeof levelMap === "object" ? levelMap[level] : undefined;
	return typeof mapped === "string" && mapped.trim().length > 0 ? mapped.trim() : level;
}

function resetRun(st: HookState): void {
	st.isInitialUserTurn = true;
	st.previousTurnTools = [];
	st.hasErrorRecovery = false;
	st.consecutiveReadOnlyToolTurns = 0;
	st.turnStartMs = null;
	st.messageStartMs = null;
	st.firstUpdateMs = null;
}

function readUsageFromMessage(message: unknown) {
	if (!message || typeof message !== "object") return {};
	const usage = (message as { usage?: unknown }).usage;
	if (!usage || typeof usage !== "object") return {};
	const rec = usage as Record<string, unknown>;
	return {
		inputTokens: typeof rec.input === "number" ? rec.input : undefined,
		cacheReadTokens: typeof rec.cacheRead === "number" ? rec.cacheRead : undefined,
		cacheWriteTokens: typeof rec.cacheWrite === "number" ? rec.cacheWrite : undefined,
	};
}

function resolveSupportedLevels(model: unknown): readonly ThinkingPolicyLevel[] | undefined {
	if (!model || typeof model !== "object") return undefined;
	const levelMap = (model as { thinkingLevelMap?: Record<string, unknown> }).thinkingLevelMap;
	if (!levelMap || typeof levelMap !== "object") return undefined;
	const all: readonly ThinkingPolicyLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	const supported = all.filter((level) => levelMap[level] !== null && levelMap[level] !== undefined);
	return supported.length > 0 ? supported : undefined;
}

function handleTurnEnd(
	pi: ExtensionAPI,
	st: HookState,
	tracker: FastModelGuidanceTracker,
	event: TurnEndEvent,
	ctx: ExtensionContext,
	now: () => number,
	onFastModelGuidance?: (payload: FastModelGuidancePayload) => void,
): void {
	const toolResults = Array.isArray(event?.toolResults) ? event.toolResults : [];
	const toolNames = toolResults
		.map((r) => (r && typeof r === "object" && typeof r.toolName === "string" ? r.toolName.trim() : ""))
		.filter(Boolean);
	const hasUnnamedTool = toolNames.length !== toolResults.length;
	const isToolTurn = toolResults.length > 0;
	if (isToolTurn) {
		st.isInitialUserTurn = false;
		st.previousTurnTools = hasUnnamedTool ? ["__unknown_tool__"] : toolNames;
		st.hasErrorRecovery =
			event.outcome === "error" ||
			toolResults.some((r) => Boolean(r && typeof r === "object" && (r as { isError?: boolean }).isError));
		st.consecutiveReadOnlyToolTurns =
			!st.hasErrorRecovery && !hasUnnamedTool && isPureLookupToolSet(toolNames)
				? st.consecutiveReadOnlyToolTurns + 1
				: 0;
	} else {
		resetRun(st);
	}
	const firstTokenMs = st.firstUpdateMs ?? st.messageStartMs;
	const prePlusTtftMs =
		st.turnStartMs !== null && firstTokenMs !== null ? Math.max(0, firstTokenMs - st.turnStartMs) : undefined;
	const guidance = tracker.observe({
		provider: ctx?.model?.provider,
		modelId: ctx?.model?.id,
		isToolTurn,
		...readUsageFromMessage(event?.message),
		prePlusTtftMs,
		timestamp: now(),
	});
	if (guidance) {
		pi.appendEntry(FAST_MODEL_GUIDANCE_ENTRY, guidance);
		onFastModelGuidance?.(guidance);
	}
}

function handleBeforeProviderRequest(
	pi: ExtensionAPI,
	st: HookState,
	payload: unknown,
	ctx: ExtensionContext,
	options: ThinkingAndGuidanceHookOptions,
): unknown {
	try {
		const configured = (pi.getThinkingLevel?.() ?? "off") as ThinkingPolicyLevel;
		const modelRecord = ctx?.model as { provider?: string; id?: string; api?: string } | undefined;
		const decision = recommendTurnThinkingLevel({
			configuredLevel: configured,
			model: modelRecord
				? {
						provider: modelRecord.provider,
						modelId: modelRecord.id,
						api: modelRecord.api,
						supportedLevels: resolveSupportedLevels(ctx?.model),
					}
				: undefined,
			userPinned: st.userPinned,
			mode: options.mode ?? resolveThinkingPolicyMode(options.env),
			isInitialUserTurn: st.isInitialUserTurn,
			userPrompt: st.lastUserPrompt,
			previousTurnTools: st.previousTurnTools,
			hasErrorRecovery: st.hasErrorRecovery,
			consecutiveReadOnlyToolTurns: st.consecutiveReadOnlyToolTurns,
		});
		options.onThinkingDecision?.(decision);
		if (!decision.steppedDown) return undefined;
		const wireLevel = resolveWireThinkingLevel(ctx?.model, decision.effectiveLevel);
		return applyThinkingLevelToPayload(payload, decision.effectiveLevel, wireLevel);
	} catch {
		return undefined;
	}
}

/**
 * Registers Pi-native hooks for routine tool-turn thinking-level step-down via `before_provider_request`
 * (zero prefix drift) and fast high-cache model guidance metadata (zero prompt mutation).
 */
export function registerThinkingAndModelGuidance(
	pi: ExtensionAPI,
	options: ThinkingAndGuidanceHookOptions = {},
): void {
	const now = options.now ?? Date.now;
	const tracker = createFastModelGuidanceTracker(options.guidance);
	const st: HookState = {
		userPinned: options.userPinned === true,
		activeModelKey: "",
		isInitialUserTurn: true,
		lastUserPrompt: undefined,
		previousTurnTools: [],
		hasErrorRecovery: false,
		consecutiveReadOnlyToolTurns: 0,
		turnStartMs: null,
		messageStartMs: null,
		firstUpdateMs: null,
	};

	pi.on("session_start", (_event, ctx) => {
		st.userPinned = options.userPinned === true;
		st.activeModelKey = modelKeyOf(ctx?.model);
		st.lastUserPrompt = undefined;
		resetRun(st);
		tracker.reset();
	});
	pi.on("session_shutdown", () => {
		st.activeModelKey = "";
		st.lastUserPrompt = undefined;
		resetRun(st);
		tracker.reset();
	});
	pi.on("model_select", (_event, ctx) => {
		const nextKey = modelKeyOf(ctx?.model);
		if (nextKey) st.activeModelKey = nextKey;
		tracker.reset();
	});
	pi.on("thinking_level_select", (_event, ctx) => {
		const currentKey = modelKeyOf(ctx?.model);
		if (st.activeModelKey && currentKey && currentKey !== st.activeModelKey) {
			st.activeModelKey = currentKey;
			return;
		}
		if (currentKey) st.activeModelKey = currentKey;
		st.userPinned = true;
	});
	pi.on("before_agent_start", (event, ctx) => {
		const currentKey = modelKeyOf(ctx?.model);
		if (currentKey) st.activeModelKey = currentKey;
		resetRun(st);
		st.lastUserPrompt = event?.messageType === "user" ? event.prompt : undefined;
		return undefined;
	});
	pi.on("turn_start", (event) => {
		st.turnStartMs =
			typeof event?.timestamp === "number" && Number.isFinite(event.timestamp) ? event.timestamp : now();
		st.messageStartMs = null;
		st.firstUpdateMs = null;
	});
	pi.on("message_start", (event) => {
		if (st.messageStartMs !== null || st.turnStartMs === null) return;
		if ((event?.message as { role?: string } | undefined)?.role === "assistant") st.messageStartMs = now();
	});
	pi.on("message_update", () => {
		if (st.firstUpdateMs === null && st.turnStartMs !== null) st.firstUpdateMs = now();
	});
	pi.on("turn_end", (event, ctx) =>
		handleTurnEnd(pi, st, tracker, event, ctx, now, options.onFastModelGuidance),
	);
	pi.on("before_provider_request", (event, ctx) =>
		handleBeforeProviderRequest(pi, st, event?.payload, ctx, options),
	);
}
