import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { classifyTurnDetailed, createJev } from "../models/jev.ts";
import { DEFAULT_JEV_THRESHOLD, type ModelSettings, resolveModelSettings } from "../models/settings.ts";
import { AVAILABLE_BOT_ROUTES, botDispatchSuggestion, domainToBotRoute } from "./bot-dispatch.ts";
import { diagnosticLines } from "./classify.ts";
import { type RouterOptions, residentSkillNames, resolveRouterConfig } from "./config.ts";
import { domainById } from "./domains.ts";
import {
	assertDomainIds,
	expandDomains,
	expandedDomains,
	MAX_UNLOCKED_SKILLS_PER_LOAD,
	unloadCapabilities,
	unlockedSkills,
} from "./expand.ts";
import { namedSkills, ruleHint, splitPrompt } from "./hint.ts";
import { type LiveSkillsCache, resolveLiveSkills } from "./live-skills.ts";
import { emitBotDispatchCorpus, mergeTurnRecallTrace } from "./recall-corpus-bridge.ts";
import {
	RECALL_MESSAGE_TYPE,
	runPostTurnRecallAndMemoryGate,
	runPreTurnRecall,
	type TurnRecallTrace,
} from "./recall-hooks.ts";
import { hintText, renderUnlockedSelection } from "./render.ts";
import {
	createRouterState,
	formatChange,
	LOAD_TOOL,
	newDiagnostics,
	pinnedSkillNames,
	type RouterState,
	refreshIndex,
	requireConfig,
	visibleSkills,
} from "./router.ts";
import { directorySkillFile } from "./store.ts";
import { startPolling, watchedPaths } from "./watch.ts";

export const HINT_MESSAGE = "drone-route-hint";
/** E1 default: rule hints at or above the threshold are injected; below it Jev is asked (with the user's key). */
export const HINT_THRESHOLD = DEFAULT_JEV_THRESHOLD;

function domainsOf(ids: Iterable<string>) {
	return [...ids].flatMap((id) => {
		const domain = domainById(id);
		return domain ? [domain] : [];
	});
}

interface TurnRoute {
	namedNames: Set<string>;
	hint?: { domains: string[]; expanded: boolean; details: Record<string, unknown> };
	dispatchTraceId?: string;
	suggestedBot?: string;
}

/**
 * Extracts only the latest prior user utterance text from the session branch (stripped of any expanded
 * `<skill>` wrapper). Never reads assistant replies, tool outputs, file contents, or memory entries.
 */
function previousUserIntent(branch: readonly unknown[]): string | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as { type?: unknown; message?: { role?: unknown; content?: unknown } } | null;
		if (entry?.type !== "message" || entry.message?.role !== "user") continue;
		const content = entry.message.content;
		const raw =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content
							.flatMap((block) => {
								const part = block as { type?: unknown; text?: unknown } | null;
								return part?.type === "text" && typeof part.text === "string" ? [part.text] : [];
							})
							.join("\n")
					: "";
		const text = splitPrompt(raw).text.trim();
		if (text) return text;
	}
	return undefined;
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
	const answer = jev
		? await classifyTurnDetailed(jev, text, settings.threshold, previousUserText)
		: undefined;
	if (!answer) return undefined;
	const domains = answer.domain ? [answer.domain] : [];
	const route = domainToBotRoute(domains);
	const dispatchTraceId = randomUUID();
	emitBotDispatchCorpus(pi, {
		traceId: dispatchTraceId,
		modelLabel: answer.model,
		request: text,
		candidates: AVAILABLE_BOT_ROUTES,
		route,
		confidence: answer.confidence,
		belowThreshold: answer.belowThreshold,
	});
	if (answer.belowThreshold) return undefined;
	return {
		domains,
		confidence: answer.confidence,
		dispatchTraceId,
		suggestedBot: route !== "none" ? route : undefined,
	};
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
	const named = namedSkills(prompt, state.entries);
	const namedNames = new Set(named.map((entry) => entry.name));
	if (named.length) {
		const domains = [...new Set(named.map((entry) => entry.domain))];
		const fresh = domains.filter((id) => !expanded.has(id));
		if (fresh.length) expandDomains(pi, state.entries, fresh, "named", { explicitSkills: [...namedNames] });
		for (const id of fresh) expanded.add(id);
		const details = { v: 1, domains, source: "named", confidence: 1, named: [...namedNames] };
		return { namedNames, hint: { domains, expanded: true, details } };
	}
	const text = splitPrompt(prompt).text;
	const rule = ruleHint(text);
	const settings = resolveModelSettings(pi, requireConfig(state).models);
	const hint =
		rule && rule.confidence >= settings.threshold
			? { ...rule, source: "rule" as const, dispatchTraceId: undefined, suggestedBot: undefined }
			: await jevHint(pi, ctx, settings, text, previousUserIntent(branch)).then((jev) =>
					jev ? { ...jev, source: "jev" as const } : undefined,
				);
	if (!hint) return { namedNames };
	const details = {
		v: 1,
		domains: hint.domains,
		source: hint.source,
		confidence: hint.confidence,
		named: [],
	};
	return {
		namedNames,
		hint: { domains: hint.domains, expanded: false, details },
		...(hint.dispatchTraceId ? { dispatchTraceId: hint.dispatchTraceId } : {}),
		...(hint.suggestedBot ? { suggestedBot: hint.suggestedBot } : {}),
	};
}

function buildPreTurnMessage(
	turn: TurnRoute,
	recall: Awaited<ReturnType<typeof runPreTurnRecall>> | undefined,
): BeforeAgentStartEventResult | undefined {
	if (!turn.hint && !recall?.contextBlock) return undefined;
	const parts: string[] = [];
	if (turn.hint) {
		const baseContent = hintText(domainsOf(turn.hint.domains), turn.hint.expanded);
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
	const options = event.systemPromptOptions;
	const loaded = resolveLiveSkills(
		options.skills ?? [],
		requireConfig(state),
		ctx.cwd,
		state.dirty,
		liveCache,
	);
	await refreshIndex(pi, state, loaded, ctx.modelRegistry);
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
	lastTrace.current = mergeTurnRecallTrace(recall?.trace, turn.dispatchTraceId, turn.suggestedBot);
	const unlocked = unlockedSkills(ctx.sessionManager.getBranch(), state.entries);
	options.skills = visibleSkills(loaded, state, {
		resident: new Set([...residentSkillNames(loaded.map((skill) => skill.name)), ...pinnedSkillNames(state)]),
		unlocked,
		domains: expanded,
		named: turn.namedNames,
	});
	return buildPreTurnMessage(turn, recall);
}

interface LoadToolParams {
	action?: "load" | "unload" | "reset";
	query?: string;
	domain?: string;
	domains?: string[];
	skills?: string[];
	maxSkills?: number;
	task?: string;
}

function executeCapabilityLoad(pi: ExtensionAPI, state: RouterState, params: LoadToolParams) {
	const action = params.action ?? "load";
	const domains = [
		...new Set([...(params.domains ?? []), ...(params.domain?.trim() ? [params.domain.trim()] : [])]),
	];
	if (domains.length) assertDomainIds(domains);
	if (action === "reset") {
		const record = unloadCapabilities(pi, { action: "reset" });
		return {
			content: [{ type: "text" as const, text: "Cleared all unlocked skills from the active catalog." }],
			details: record,
		};
	}
	if (action === "unload") {
		const skills = params.skills?.filter((s) => s.trim().length > 0) ?? [];
		const record = unloadCapabilities(pi, { action: "unload", domains, skills });
		const what = skills.length
			? `skills: ${skills.join(", ")}`
			: domains.length
				? `domains: ${domains.join(", ")}`
				: "none";
		return { content: [{ type: "text" as const, text: `Unloaded ${what}.` }], details: record };
	}
	const query = (params.query ?? params.task ?? "").trim();
	if (!domains.length && !query) {
		throw new Error("capability_load requires at least one domain or a query");
	}
	const record = expandDomains(pi, state.entries, domains, "capability_load", {
		query,
		maxSkills: params.maxSkills,
	});
	const selectedSet = new Set(record.skills ?? []);
	const selectedEntries = state.entries.filter(
		(entry) => entry.kind === "skill" && selectedSet.has(entry.name),
	);
	const text = renderUnlockedSelection(selectedEntries, domainsOf(record.domains), state.entries);
	const activated = record.activated.length ? `\nActivated tools: ${record.activated.join(", ")}` : "";
	return { content: [{ type: "text" as const, text: `${text}${activated}` }], details: record };
}

function registerLoadTool(pi: ExtensionAPI, state: RouterState): void {
	pi.registerTool({
		name: LOAD_TOOL,
		label: "Capability load",
		description:
			"Unlock at most Top 2-3 matching skills (hard cap 3) by task query and/or domain from capability-directory, activate domain tools, or unload/reset completed-stage skills.",
		promptSnippet: "Unlock Top 2-3 skills by query/domain or unload completed-stage skills",
		parameters: Type.Object({
			action: Type.Optional(
				Type.Union([Type.Literal("load"), Type.Literal("unload"), Type.Literal("reset")], {
					description:
						"load (default), unload (deactivate skills/domains), or reset (clear all unlocked skills)",
				}),
			),
			query: Type.Optional(Type.String({ description: "Task intent keywords to rank Top 2-3 skills" })),
			domain: Type.Optional(Type.String({ description: "Single domain id from capability-directory" })),
			domains: Type.Optional(
				Type.Array(Type.String(), { description: "Domain ids from capability-directory" }),
			),
			skills: Type.Optional(
				Type.Array(Type.String(), { description: "Skill names to unload when action is 'unload'" }),
			),
			maxSkills: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: MAX_UNLOCKED_SKILLS_PER_LOAD,
					description: "Maximum skills to unlock (default 3, hard cap 3)",
				}),
			),
			task: Type.Optional(Type.String({ description: "Alias for query: what the capability is needed for" })),
		}),
		async execute(_toolCallId, params) {
			return executeCapabilityLoad(pi, state, params);
		},
	});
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
		state.stopPolling ??= startPolling(
			watchedPaths(config.agentDir, ctx.cwd, config.homeDir),
			config.pollIntervalMs,
			config.watcher,
			() => {
				state.dirty = true;
			},
		);
	});
	pi.on("resources_discover", async () => {
		const file = directorySkillFile(requireConfig(state).indexDir);
		return existsSync(file) ? { skillPaths: [dirname(dirname(file))] } : undefined;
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
	});
	registerLoadTool(pi, state);
	pi.registerCommand("capability-reindex", {
		description: "Rebuild the capability index and report what changed",
		handler: async (_args, ctx) => {
			const liveSkills = resolveLiveSkills(
				ctx.getSystemPromptOptions().skills ?? [],
				requireConfig(state),
				ctx.cwd,
				true,
				liveCache,
			);
			const change = await refreshIndex(pi, state, liveSkills, ctx.modelRegistry, true);
			ctx.ui.notify(formatChange(change), "info");
			const problems = diagnosticLines(state.entries);
			for (const line of problems) state.warned.add(line);
			if (problems.length) ctx.ui.notify(`能力索引诊断：\n${problems.join("\n")}`, "warning");
		},
	});
}
