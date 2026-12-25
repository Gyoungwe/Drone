import { randomUUID } from "node:crypto";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { matchIntentGate } from "@gyoungwe/drone-contracts";
import { getTurnHarnessOverride } from "../custom-override/runtime.ts";
import { classifyTurnDetailed, createJev } from "../models/jev.ts";
import { DEFAULT_JEV_THRESHOLD, type ModelSettings, resolveModelSettings } from "../models/settings.ts";
import { autoUnlockRouteAsync } from "./auto-unlock.ts";
import { AVAILABLE_BOT_ROUTES, domainToBotRoute } from "./bot-dispatch.ts";
import { watchCapabilities } from "./capabilities.ts";
import { diagnosticLines } from "./classify.ts";
import { type RouterOptions, resolveRouterConfig } from "./config.ts";
import { expandDomains, expandedDomains } from "./expand.ts";
import { metaGateHint, namedSkills, ruleHint, ruleRoute, splitPrompt } from "./hint.ts";
import type { LiveSkillsCache } from "./live-skills.ts";
import { registerLoadTool } from "./load-tool.ts";
import { consumePendingPlanGuidance, type PendingPlanPrompt, registerPlanCommand } from "./plan-command.ts";
import { emitBotDispatchCorpus, mergeTurnRecallTrace } from "./recall-corpus-bridge.ts";
import { runPostTurnRecall, runPreTurnRecall, type TurnRecallTrace } from "./recall-hooks.ts";
import {
	buildContextRecallEntry,
	CONTEXT_RECALL_ENTRY_TYPE,
	previousUserIntent,
	resolveDecisionEngine,
} from "./recall-telemetry.ts";
import { DIRECTORY_SKILL } from "./render.ts";
import { prepareRoutePrompt } from "./route-carry.ts";
import {
	buildPreTurnMessage,
	HINT_MESSAGE,
	hintTurn,
	type RoutingHint,
	stripOlderRouteHints,
	type TurnRoute,
} from "./route-message.ts";
import {
	createRouterState,
	formatChange,
	newDiagnostics,
	type RouterState,
	refreshIndex,
	requireConfig,
	stableResidentSkills,
} from "./router.ts";
import { allowedLiveSkills } from "./skill-policy.ts";
import { createSkillEmbeddingCache, type SkillEmbeddingCache } from "./skill-prefilter.ts";
import { directorySkillRoot } from "./store.ts";
import { applyTurnGate, normalizeGateName, registerTurnGateHook } from "./turn-gate.ts";
import { startPolling, watchedPaths } from "./watch.ts";

export { HINT_MESSAGE };
export const HINT_THRESHOLD = DEFAULT_JEV_THRESHOLD;

async function jevHint(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	settings: ModelSettings,
	text: string,
	previousUserText?: string,
) {
	if (settings.jev?.turnRouting === false) return undefined;
	const jev = await createJev(ctx.modelRegistry, settings);
	const startedAt = Date.now();
	const answer = jev
		? await classifyTurnDetailed(jev, text, settings.threshold, previousUserText)
		: undefined;
	const latencyMs = Date.now() - startedAt;
	if (!answer) return undefined;
	const engine = resolveDecisionEngine(settings);
	const domains = answer.domain ? [answer.domain] : [];
	const route = domainToBotRoute(domains, text);
	const dispatchTraceId = randomUUID();
	emitBotDispatchCorpus(pi, {
		traceId: dispatchTraceId,
		modelLabel: answer.model,
		engine,
		latencyMs,
		request: text,
		candidates: AVAILABLE_BOT_ROUTES,
		route,
		confidence: answer.confidence,
		belowThreshold: answer.belowThreshold,
		domain: domains,
	});
	return {
		domains,
		confidence: answer.confidence,
		belowThreshold: answer.belowThreshold,
		engine,
		latencyMs,
		dispatchTraceId,
		suggestedBot: route !== "none" ? route : undefined,
	};
}

function weakRuleRoute(
	rule: NonNullable<ReturnType<typeof ruleHint>>,
	jev: Awaited<ReturnType<typeof jevHint>>,
): RoutingHint | undefined {
	if (!jev) return rule.domains.length === 1 ? ruleRoute(rule) : undefined;
	const domain = jev.domains[0];
	if (domain && rule.domains.includes(domain) && jev.confidence >= 0.45) return { ...jev, source: "jev" };
	if ((!domain || !rule.domains.includes(domain)) && jev.confidence >= 0.7) return { ...jev, source: "jev" };
	return rule.domains.length === 1 ? ruleRoute(rule) : undefined;
}

const carryRoute = (domains: readonly string[]): RoutingHint => ({
	domains: [...domains],
	source: "carry",
	carried: true,
});

function namedSkillRoute(
	pi: ExtensionAPI,
	state: RouterState,
	expanded: Set<string>,
	namedNames: Set<string>,
	named: readonly ReturnType<typeof namedSkills>[number][],
	explicitCapabilityRequest: boolean,
	primaryRuleDomains: readonly string[] = [],
): TurnRoute {
	const domains = [...new Set([...primaryRuleDomains, ...named.map((entry) => entry.domain)])].slice(0, 2);
	const fresh = domains.filter((id) => !expanded.has(id));
	if (fresh.length) expandDomains(pi, state.entries, fresh, "named", { explicitSkills: [...namedNames] });
	for (const id of fresh) expanded.add(id);
	const hint: RoutingHint = { domains, source: "named", confidence: primaryRuleDomains.length ? 0.9 : 0.8 };
	return hintTurn(namedNames, hint, explicitCapabilityRequest, true, [...namedNames], fresh);
}

function resolveRoutingHint(
	rule: ReturnType<typeof ruleHint>,
	jev: Awaited<ReturnType<typeof jevHint>>,
	prepared: ReturnType<typeof prepareRoutePrompt>,
): RoutingHint | undefined {
	const chosen =
		rule?.strength === "weak"
			? weakRuleRoute(rule, jev)
			: jev && !jev.belowThreshold
				? { ...jev, source: "jev" as const }
				: undefined;
	return (
		chosen ??
		(prepared.explicitCapabilityRequest ? { domains: [], source: "carry", carried: false } : undefined)
	);
}

function finalizeModelOrFallbackRoute(
	namedNames: Set<string>,
	rule: ReturnType<typeof ruleHint>,
	jev: Awaited<ReturnType<typeof jevHint>>,
	prepared: ReturnType<typeof prepareRoutePrompt>,
	meta: { local: boolean; elapsedMs: number; attemptedEngine: string },
): TurnRoute {
	const { local, elapsedMs, attemptedEngine } = meta;
	const explicit = prepared.explicitCapabilityRequest;
	if (local && jev && !jev.belowThreshold) {
		return hintTurn(
			namedNames,
			{
				...jev,
				source: "jev",
				attemptedEngine,
				selectedEngine: jev.engine,
				fallbackUsed: false,
				reason: "model-hit",
			},
			explicit,
		);
	}
	const fallbackReason = !jev
		? "model-unavailable"
		: jev.belowThreshold
			? "below-threshold"
			: "rule-fallback";
	if (rule?.strength === "strong") {
		return hintTurn(
			namedNames,
			{
				...ruleRoute(rule),
				latencyMs: elapsedMs,
				attemptedEngine,
				selectedEngine: "rules",
				fallbackUsed: true,
				reason: fallbackReason,
			},
			explicit,
		);
	}
	const hint = resolveRoutingHint(rule, local ? undefined : jev, prepared);
	if (!hint) return { namedNames };
	const fallbackUsed = hint.source !== "jev";
	const selectedEngine =
		hint.source === "jev" ? (hint.engine ?? attemptedEngine) : hint.source === "rule" ? "rules" : hint.source;
	return hintTurn(
		namedNames,
		{
			...hint,
			latencyMs: hint.latencyMs ?? elapsedMs,
			attemptedEngine,
			selectedEngine,
			fallbackUsed,
			reason: fallbackUsed ? fallbackReason : "model-hit",
		},
		explicit,
	);
}

async function routeTurn(
	pi: ExtensionAPI,
	state: RouterState,
	ctx: ExtensionContext,
	prompt: string,
	expanded: Set<string>,
	branch: readonly unknown[],
): Promise<TurnRoute> {
	const split = splitPrompt(prompt);
	const prepared = prepareRoutePrompt(split.text, branch);
	const named = namedSkills(prompt, state.entries);
	const namedNames = new Set(named.map((entry) => entry.name));
	const { text, explicitCapabilityRequest: explicit } = prepared;
	const gate = !split.invoked && !named.length ? matchIntentGate(text) : undefined;
	if (gate) return hintTurn(namedNames, metaGateHint(gate), explicit);
	const rule = text ? ruleHint(text, getTurnHarnessOverride(pi).effective.domainAliases) : undefined;
	if (named.length) {
		const primaryRuleDomains =
			rule?.strength === "strong" &&
			(!rule.explicitSkills?.length || rule.explicitSkills.some((skill) => namedNames.has(skill)))
				? rule.domains
				: undefined;
		return namedSkillRoute(pi, state, expanded, namedNames, named, explicit, primaryRuleDomains);
	}
	if (prepared.continuation || !text) return hintTurn(namedNames, carryRoute(prepared.domains), explicit);
	const settings = resolveModelSettings(pi, requireConfig(state).models);
	const local = settings.jev?.provider === "laya-local";
	const attemptedEngine = resolveDecisionEngine(settings);
	if (
		rule?.strength === "meta" ||
		((!local || rule?.explicitSkills?.length) && rule?.strength === "strong")
	) {
		const reason = rule.strength === "meta" ? "meta-rule" : "strong-rule-without-local";
		return hintTurn(
			namedNames,
			{ ...ruleRoute(rule), selectedEngine: "rules", fallbackUsed: false, reason },
			explicit,
		);
	}
	const startedAt = Date.now();
	const jev = await jevHint(pi, ctx, settings, text, previousUserIntent(branch)).catch(() => undefined);
	const elapsedMs = jev?.latencyMs ?? Date.now() - startedAt;
	return finalizeModelOrFallbackRoute(namedNames, rule, jev, prepared, { local, elapsedMs, attemptedEngine });
}

async function beforeAgentStart(
	pi: ExtensionAPI,
	state: RouterState,
	liveCache: LiveSkillsCache,
	embeddingCache: SkillEmbeddingCache,
	lastTrace: { current?: TurnRecallTrace },
	pendingPlan: PendingPlanPrompt,
	event: BeforeAgentStartEvent,
	ctx: ExtensionContext,
): Promise<BeforeAgentStartEventResult | undefined> {
	ctx.ui?.setStatus?.("drone-capability", undefined);
	const options = event.systemPromptOptions;
	const rawSkills = options.skills ?? [];
	const sessionId = ctx.sessionManager.getSessionId();
	const loaded = allowedLiveSkills(pi, state, liveCache, rawSkills, ctx.cwd, state.dirty, sessionId);
	await refreshIndex(pi, state, loaded, ctx.modelRegistry, false, ctx.cwd);
	const allBeforeGate = liveCache.skills?.length ? [...rawSkills, ...liveCache.skills] : rawSkills;
	const gatePolicy = applyTurnGate(pi, state, options, loaded, allBeforeGate, sessionId);
	for (const line of newDiagnostics(state)) ctx.ui.notify(`能力索引：${line}`, "warning");
	const branch = ctx.sessionManager.getBranch();
	const expanded = expandedDomains(branch);
	const settings = resolveModelSettings(pi, requireConfig(state).models);
	const [turn, recall] =
		event.messageType === "user"
			? await Promise.all([
					routeTurn(pi, state, ctx, event.prompt, expanded, branch),
					runPreTurnRecall(pi, ctx, settings, splitPrompt(event.prompt).text, expanded, branch).catch(
						() => undefined,
					),
				])
			: [{ namedNames: new Set<string>() } as TurnRoute, undefined];
	if (event.messageType === "user") {
		await autoUnlockRouteAsync(
			pi,
			ctx,
			state.entries,
			ctx.sessionManager.getBranch(),
			turn.hint,
			prepareRoutePrompt(splitPrompt(event.prompt).text, branch).text,
			{ policy: gatePolicy, embeddingCache },
		);
	}
	lastTrace.current = mergeTurnRecallTrace(recall?.trace, turn.dispatchTraceId, turn.suggestedBot);
	const recallEntry = buildContextRecallEntry(recall);
	if (recallEntry) pi.appendEntry(CONTEXT_RECALL_ENTRY_TYPE, recallEntry);
	const hasRealSkills = loaded.some((s) => normalizeGateName(s.name) !== DIRECTORY_SKILL);
	options.skills =
		gatePolicy && !hasRealSkills ? [] : stableResidentSkills(loaded, state, ctx.model?.provider);
	const canDelegate =
		event.messageType === "user" &&
		typeof pi.getActiveTools === "function" &&
		pi.getActiveTools().includes("subagent");
	const userPrompt = event.messageType === "user" ? splitPrompt(event.prompt).text : undefined;
	const planGuidance = consumePendingPlanGuidance(pendingPlan, event.messageType === "user");
	return buildPreTurnMessage(
		turn,
		recall,
		ctx.model?.provider,
		userPrompt,
		canDelegate,
		state.entries,
		planGuidance,
	);
}

/** Registers the router: index upkeep, level-0 directory, `capability_load`, hints and `/capability-reindex`. */
export function registerRouter(pi: ExtensionAPI, options: RouterOptions = {}): void {
	const state = createRouterState();
	watchCapabilities(pi, state);
	registerTurnGateHook(pi);
	const liveCache: LiveSkillsCache = {};
	const embeddingCache = createSkillEmbeddingCache();
	const lastTrace: { current?: TurnRecallTrace } = {};
	const pendingPlan: PendingPlanPrompt = {};
	pi.on("session_start", async (_event, ctx) => {
		pendingPlan.current = undefined;
		state.config ??= await resolveRouterConfig(options);
		state.dirty = true;
		liveCache.skills = liveCache.scannedDirs = liveCache.projectPiTrusted = undefined;
		const config = state.config;
		if (!state.stopPolling || state.watchedCwd !== ctx.cwd) {
			state.stopPolling?.();
			state.watchedCwd = ctx.cwd;
			state.stopPolling = startPolling(
				watchedPaths(config.agentDir, ctx.cwd, config.homeDir),
				config.pollIntervalMs,
				config.watcher,
				() => {
					state.dirty = true;
				},
			);
		}
	});
	pi.on("resources_discover", async (event) => {
		const root = directorySkillRoot(requireConfig(state).indexDir, event.cwd);
		return root ? { skillPaths: [root] } : undefined;
	});
	pi.on("before_agent_start", (event, ctx) =>
		beforeAgentStart(pi, state, liveCache, embeddingCache, lastTrace, pendingPlan, event, ctx),
	);
	pi.on("context", (event) => stripOlderRouteHints(event.messages));
	pi.on("agent_end", (event) => {
		const trace = lastTrace.current;
		lastTrace.current = undefined;
		if (trace) void runPostTurnRecall(pi, trace, event.messages).catch(() => undefined);
	});
	pi.on("session_shutdown", async () => {
		lastTrace.current = pendingPlan.current = undefined;
		state.stopPolling?.();
		state.stopPolling = state.watchedCwd = undefined;
	});
	registerLoadTool(pi, state);
	registerPlanCommand(pi, state, pendingPlan);
	pi.registerCommand("capability-reindex", {
		description: "Rebuild the capability index and report what changed",
		handler: async (_args, ctx) => {
			const liveSkills = allowedLiveSkills(
				pi,
				state,
				liveCache,
				ctx.getSystemPromptOptions().skills ?? [],
				ctx.cwd,
				true,
				ctx.sessionManager.getSessionId(),
			);
			const change = await refreshIndex(pi, state, liveSkills, ctx.modelRegistry, true, ctx.cwd);
			ctx.ui.notify(formatChange(change), "info");
			const problems = diagnosticLines(state.entries);
			for (const line of problems) state.warned.add(line);
			if (problems.length) ctx.ui.notify(`能力索引诊断：\n${problems.join("\n")}`, "warning");
		},
	});
}
