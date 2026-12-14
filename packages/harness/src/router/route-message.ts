import type { BeforeAgentStartEventResult } from "@earendil-works/pi-coding-agent";
import { botDispatchSuggestion, explicitReviewDispatchSuggestion } from "./bot-dispatch.ts";
import type { IndexedEntry } from "./classify.ts";
import { domainsOf } from "./load-tool.ts";
import { RECALL_MESSAGE_TYPE, type runPreTurnRecall } from "./recall-hooks.ts";
import { hintText, mcpHintLine } from "./render.ts";

export const HINT_MESSAGE = "drone-route-hint";

export interface TurnRoute {
	namedNames: Set<string>;
	hint?: { domains: string[]; expanded: boolean; details: Record<string, unknown> };
	dispatchTraceId?: string;
	suggestedBot?: string;
}

export interface RoutingHint {
	domains: string[];
	source: "rule" | "jev" | "carry" | "named";
	confidence?: number;
	engine?: string;
	category?: string;
	carried?: boolean;
	dispatchTraceId?: string;
	suggestedBot?: string;
	latencyMs?: number;
	fallbackUsed?: boolean;
	attemptedEngine?: string;
	selectedEngine?: string;
	reason?: string;
}

export function routeDetails(
	hint: RoutingHint,
	explicitCapabilityRequest: boolean,
	namedNames: readonly string[] = [],
): Record<string, unknown> {
	const selectedEngine =
		hint.selectedEngine ?? (hint.engine || (hint.source === "rule" ? "rules" : hint.source));
	return {
		v: 1,
		domains: hint.domains,
		source: hint.source,
		...(hint.engine ? { engine: hint.engine } : {}),
		...(hint.confidence !== undefined ? { confidence: hint.confidence } : {}),
		...(hint.category ? { category: hint.category } : {}),
		...(hint.carried ? { carried: true } : {}),
		...(hint.latencyMs !== undefined ? { latencyMs: hint.latencyMs } : {}),
		fallbackUsed: hint.fallbackUsed === true,
		...(hint.attemptedEngine ? { attemptedEngine: hint.attemptedEngine } : {}),
		selectedEngine,
		...(hint.reason ? { reason: hint.reason } : {}),
		named: [...namedNames],
		...(explicitCapabilityRequest ? { explicitCapabilityRequest: true } : {}),
	};
}

export function hintTurn(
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

export function buildPreTurnMessage(
	turn: TurnRoute,
	recall: Awaited<ReturnType<typeof runPreTurnRecall>> | undefined,
	provider?: string,
	prompt?: string,
	canDelegate = false,
	entries: readonly IndexedEntry[] = [],
	planGuidance?: string,
): BeforeAgentStartEventResult | undefined {
	const explicitReview = prompt ? explicitReviewDispatchSuggestion(prompt, canDelegate) : undefined;
	if (!turn.hint && !recall?.contextBlock && !explicitReview && !planGuidance) return undefined;
	const parts: string[] = [];
	if (turn.hint) {
		const baseContent = hintText(domainsOf(turn.hint.domains), turn.hint.expanded, provider);
		const mcpLine = mcpHintLine(entries, turn.hint.domains, provider);
		const confidence =
			typeof turn.hint.details.confidence === "number" ? turn.hint.details.confidence : undefined;
		const botSuggestion = botDispatchSuggestion(turn.hint.domains, confidence, { prompt, canDelegate });
		parts.push([baseContent, mcpLine, botSuggestion].filter(Boolean).join("\n"));
	} else if (explicitReview) {
		parts.push(explicitReview);
	}
	if (planGuidance) parts.push(planGuidance);
	if (recall?.contextBlock) parts.push(recall.contextBlock);
	const details = turn.hint
		? { ...turn.hint.details, ...(recall?.projectTags ? { projectTags: recall.projectTags } : {}) }
		: {
				v: 1,
				...(planGuidance ? { domains: ["research-planning"], source: "plan-command" } : {}),
				projectTags: recall?.projectTags ?? "",
				recallCount: recall?.trace.injectedCandidates.length ?? 0,
			};
	return {
		message: {
			customType: turn.hint || planGuidance ? HINT_MESSAGE : RECALL_MESSAGE_TYPE,
			content: parts.join("\n\n"),
			display: false,
			details,
		},
	};
}
