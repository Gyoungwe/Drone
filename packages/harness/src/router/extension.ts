import { randomUUID } from "node:crypto";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { classifyTurnDetailed, createJev } from "../models/jev.ts";
import { DEFAULT_JEV_THRESHOLD, type ModelSettings, resolveModelSettings } from "../models/settings.ts";
import { autoUnlockRoute } from "./auto-unlock.ts";
import { AVAILABLE_BOT_ROUTES, botDispatchSuggestion, domainToBotRoute } from "./bot-dispatch.ts";
import { diagnosticLines } from "./classify.ts";
import { type RouterOptions, resolveRouterConfig } from "./config.ts";
import { expandDomains, expandedDomains, unlockedSkills } from "./expand.ts";
import { namedSkills, ruleHint, splitPrompt } from "./hint.ts";
import type { LiveSkillsCache } from "./live-skills.ts";
import { domainsOf, registerLoadTool } from "./load-tool.ts";
import { emitBotDispatchCorpus, mergeTurnRecallTrace } from "./recall-corpus-bridge.ts";
import {
	RECALL_MESSAGE_TYPE,
	runPostTurnRecallAndMemoryGate,
	runPreTurnRecall,
	type TurnRecallTrace,
} from "./recall-hooks.ts";
import {
	buildContextRecallEntry,
	CONTEXT_RECALL_ENTRY_TYPE,
	previousUserIntent,
	resolveDecisionEngine,
} from "./recall-telemetry.ts";
import { hintText } from "./render.ts";
import { isClearlyUnrelatedText, prepareRoutePrompt } from "./route-carry.ts";
import {
	createRouterState,
	formatChange,
	newDiagnostics,
	type RouterState,
	refreshIndex,
	requireConfig,
	visibleSkillsForTurn,
} from "./router.ts";
import { allowedLiveSkills } from "./skill-policy.ts";
import { directorySkillRoot } from "./store.ts";
import { startPolling, watchedPaths } from "./watch.ts";

export const HINT_MESSAGE = "drone-route-hint";
/** Default Jev confidence floor; strong rules route directly and weak rules participate in Jev fusion. */
export const HINT_THRESHOLD = DEFAULT_JEV_THRESHOLD;

interface TurnRoute {
	namedNames: Set<string>;
	hint?: { domains: string[]; expanded: boolean; details: Record<string, unknown> };
	dispatchTraceId?: string;
	suggestedBot?: string;
}

interface RoutingHint {
	domains: string[];
	source: "rule" | "jev" | "carry" | "named";
	confidence?: number;
	engine?: string;
	category?: string;
	carried?: boolean;
	dispatchTraceId?: string;
	suggestedBot?: string;
}

/**
 * D4 fallback: the rule layer could not tell, so only the user's own sentence (and a bounded prior user
 * intent excerpt for short follow-ups) goes to Jev — and only when the user supplied a key. The sentence
 * is never logged or written to the index; `details` carry no text.
 */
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
	const route = domainToBotRoute(domains);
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
		dispatchTraceId,
		suggestedBot: route !== "none" ? route : undefined,
	};
}

function ruleRoute(rule: NonNullable<ReturnType<typeof ruleHint>>): RoutingHint {
	return {
		domains: rule.domains,
		source: "rule",
		confidence: rule.confidence,
		...(rule.category ? { category: rule.category } : {}),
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

function carryRoute(domains: readonly string[]): RoutingHint {
	return { domains: [...domains], source: "carry", carried: true };
}

function routeDetails(
	hint: RoutingHint,
	explicitCapabilityRequest: boolean,
	namedNames: readonly string[] = [],
): Record<string, unknown> {
	return {
		v: 1,
		domains: hint.domains,
		source: hint.source,
		...(hint.engine ? { engine: hint.engine } : {}),
		...(hint.confidence !== undefined ? { confidence: hint.confidence } : {}),
		...(hint.category ? { category: hint.category } : {}),
		...(hint.carried ? { carried: true } : {}),
		named: [...namedNames],
		...(explicitCapabilityRequest ? { explicitCapabilityRequest: true } : {}),
	};
}

function hintTurn(
	turnNamedNames: Set<string>,
	hint: RoutingHint,
	explicitCapabilityRequest: boolean,
	expanded = false,
	skillNames: readonly string[] = [],
): TurnRoute {
	return {
		namedNames: turnNamedNames,
		hint: {
			domains: hint.domains,
			expanded,
			details: routeDetails(hint, explicitCapabilityRequest, skillNames),
		},
		...(hint.dispatchTraceId ? { dispatchTraceId: hint.dispatchTraceId } : {}),
		...(hint.suggestedBot ? { suggestedBot: hint.suggestedBot } : {}),
	};
}

function namedSkillRoute(
	pi: ExtensionAPI,
	state: RouterState,
	expanded: Set<string>,
	namedNames: Set<string>,
	named: readonly ReturnType<typeof namedSkills>[number][],
	explicitCapabilityRequest: boolean,
): TurnRoute {
	const domains = [...new Set(named.map((entry) => entry.domain))];
	const fresh = domains.filter((id) => !expanded.has(id));
	if (fresh.length) expandDomains(pi, state.entries, fresh, "named", { explicitSkills: [...namedNames] });
	for (const id of fresh) expanded.add(id);
	return hintTurn(
		namedNames,
		{
			domains,
			source: "named",
			confidence: 1,
		},
		explicitCapabilityRequest,
		true,
		[...namedNames],
	);
}

function resolveRoutingHint(
	rule: ReturnType<typeof ruleHint>,
	jev: Awaited<ReturnType<typeof jevHint>>,
	prepared: ReturnType<typeof prepareRoutePrompt>,
	text: string,
): RoutingHint | undefined {
	const chosen =
		rule?.strength === "weak"
			? weakRuleRoute(rule, jev)
			: jev && !jev.belowThreshold
				? { ...jev, source: "jev" as const }
				: undefined;
	return (
		chosen ??
		(prepared.domains.length && !isClearlyUnrelatedText(text) ? carryRoute(prepared.domains) : undefined) ??
		(prepared.explicitCapabilityRequest ? { domains: [], source: "carry", carried: false } : undefined)
	);
}

/** D4 rule hint (with the Jev fallback) and D7 named-skill expansion for one user turn. */
async function routeTurn(
	pi: ExtensionAPI,
	state: RouterState,
	ctx: ExtensionContext,
	prompt: string,
	expanded: Set<string>,
	branch: readonly unknown[],
): Promise<TurnRoute> {
	const prepared = prepareRoutePrompt(splitPrompt(prompt).text, branch);
	const named = namedSkills(prompt, state.entries);
	const namedNames = new Set(named.map((entry) => entry.name));
	if (named.length)
		return namedSkillRoute(pi, state, expanded, namedNames, named, prepared.explicitCapabilityRequest);
	const text = prepared.text;
	if (prepared.continuation || !text)
		return hintTurn(namedNames, carryRoute(prepared.domains), prepared.explicitCapabilityRequest);
	const rule = ruleHint(text);
	if (rule?.strength === "strong" || rule?.strength === "meta")
		return hintTurn(namedNames, ruleRoute(rule), prepared.explicitCapabilityRequest);
	const settings = resolveModelSettings(pi, requireConfig(state).models);
	const jev = await jevHint(pi, ctx, settings, text, previousUserIntent(branch));
	const hint = resolveRoutingHint(rule, jev, prepared, text);
	return hint ? hintTurn(namedNames, hint, prepared.explicitCapabilityRequest) : { namedNames };
}

function buildPreTurnMessage(
	turn: TurnRoute,
	recall: Awaited<ReturnType<typeof runPreTurnRecall>> | undefined,
	provider?: string,
): BeforeAgentStartEventResult | undefined {
	if (!turn.hint && !recall?.contextBlock) return undefined;
	const parts: string[] = [];
	if (turn.hint) {
		const baseContent = hintText(domainsOf(turn.hint.domains), turn.hint.expanded, provider);
		const confidence =
			typeof turn.hint.details.confidence === "number" ? turn.hint.details.confidence : undefined;
		const botSuggestion = botDispatchSuggestion(turn.hint.domains, confidence);
		parts.push(botSuggestion ? `${baseContent}\n${botSuggestion}` : baseContent);
	}
	if (recall?.contextBlock) parts.push(recall.contextBlock);
	const details = turn.hint
		? { ...turn.hint.details, ...(recall?.projectTags ? { projectTags: recall.projectTags } : {}) }
		: {
				v: 1,
				projectTags: recall?.projectTags ?? "",
				recallCount: recall?.trace.injectedCandidates.length ?? 0,
			};
	return {
		message: {
			customType: turn.hint ? HINT_MESSAGE : RECALL_MESSAGE_TYPE,
			content: parts.join("\n\n"),
			display: false,
			details,
		},
	};
}

async function beforeAgentStart(
	pi: ExtensionAPI,
	state: RouterState,
	liveCache: LiveSkillsCache,
	lastTrace: { current?: TurnRecallTrace },
	event: BeforeAgentStartEvent,
	ctx: ExtensionContext,
): Promise<BeforeAgentStartEventResult | undefined> {
	ctx.ui?.setStatus?.("drone-capability", undefined);
	const options = event.systemPromptOptions;
	const loaded = allowedLiveSkills(
		pi,
		state,
		liveCache,
		options.skills ?? [],
		ctx.cwd,
		state.dirty,
		ctx.sessionManager.getSessionId(),
	);
	await refreshIndex(pi, state, loaded, ctx.modelRegistry, false, ctx.cwd);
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
		autoUnlockRoute(
			pi,
			ctx,
			state.entries,
			ctx.sessionManager.getBranch(),
			turn.hint,
			prepareRoutePrompt(splitPrompt(event.prompt).text, branch).text,
		);
	}
	lastTrace.current = mergeTurnRecallTrace(recall?.trace, turn.dispatchTraceId, turn.suggestedBot);
	const recallEntry = buildContextRecallEntry(recall);
	if (recallEntry) pi.appendEntry(CONTEXT_RECALL_ENTRY_TYPE, recallEntry);
	const unlocked = unlockedSkills(ctx.sessionManager.getBranch(), state.entries);
	options.skills = visibleSkillsForTurn(
		loaded,
		state,
		{ unlocked, domains: expanded, named: turn.namedNames },
		ctx.model?.provider,
	);
	return buildPreTurnMessage(turn, recall, ctx.model?.provider);
}

/** Registers the router: index upkeep, level-0 directory, `capability_load`, hints and `/capability-reindex`. */
export function registerRouter(pi: ExtensionAPI, options: RouterOptions = {}): void {
	const state = createRouterState();
	const liveCache: LiveSkillsCache = {};
	const lastTrace: { current?: TurnRecallTrace } = {};
	pi.on("session_start", async (_event, ctx) => {
		state.config ??= await resolveRouterConfig(options);
		state.dirty = true;
		liveCache.skills = undefined;
		liveCache.scannedDirs = undefined;
		liveCache.projectPiTrusted = undefined;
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
	pi.on("before_agent_start", (event, ctx) => beforeAgentStart(pi, state, liveCache, lastTrace, event, ctx));
	pi.on("agent_end", (event, ctx) => {
		const trace = lastTrace.current;
		lastTrace.current = undefined;
		if (!trace || !state.config) return;
		try {
			const settings = resolveModelSettings(pi, state.config.models);
			void runPostTurnRecallAndMemoryGate(pi, ctx, settings, trace, event.messages).catch(() => undefined);
		} catch {
			// Never block or throw at agent_end.
		}
	});
	pi.on("session_shutdown", async () => {
		lastTrace.current = undefined;
		state.stopPolling?.();
		state.stopPolling = undefined;
		state.watchedCwd = undefined;
	});
	registerLoadTool(pi, state);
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
