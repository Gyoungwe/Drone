import type { BeforeAgentStartEventResult } from "@earendil-works/pi-coding-agent";
import { botDispatchSuggestion, explicitReviewDispatchSuggestion } from "./bot-dispatch.ts";
import type { IndexedEntry } from "./classify.ts";
import { domainsOf } from "./load-tool.ts";
import { RECALL_MESSAGE_TYPE, type runPreTurnRecall } from "./recall-hooks.ts";
import { hintText, mcpHintLine, unlockedSkillsHintBlock } from "./render.ts";

export const HINT_MESSAGE = "drone-route-hint";

const RAW_DESKTOP_CONTROL_INTENT_RE =
	/agent[-_ ]?desktop|computer[-_ ]?use|desktop[-_ ]?control|桌面操控|桌面控制|操作桌面|操控桌面|控制桌面|本地桌面|桌面应用|后台(?:读取|操作|操控|控制|点击|输入).*窗口|窗口树|无障碍树|\b(?:GraphPad\s*Prism|Origin(?:Pro)?|PyMOL|IGV|Calculator|TextEdit|Excel|WeChat|Finder)\b|计算器|文本编辑|微信|访达/iu;

/** Strictly checks raw user prompt for explicit desktop GUI control intent (never matches rendered skill hints or Notion/Linear/GitHub/Slack). */
export function hasExplicitDesktopControlIntent(prompt: string | undefined): boolean {
	return typeof prompt === "string" && RAW_DESKTOP_CONTROL_INTENT_RE.test(prompt);
}

export interface TurnRoute {
	namedNames: Set<string>;
	hint?: {
		domains: string[];
		expanded: boolean;
		alreadyExpanded?: boolean;
		newlyUnlockedDomains?: string[];
		newlyUnlockedSkills?: string[];
		details: Record<string, unknown>;
	};
	dispatchTraceId?: string;
	suggestedBot?: string;
}

export interface RoutingHint {
	domains: string[];
	source: "rule" | "jev" | "carry" | "named" | "meta";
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
	readonly explicitSkills?: readonly string[];
	readonly desktopControlIntent?: boolean;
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
		...(hint.explicitSkills?.length ? { explicitSkills: [...hint.explicitSkills] } : {}),
		...(explicitCapabilityRequest ? { explicitCapabilityRequest: true } : {}),
		...(hint.desktopControlIntent ? { desktopControlIntent: true } : {}),
	};
}

export function hintTurn(
	turnNamedNames: Set<string>,
	hint: RoutingHint,
	explicitCapabilityRequest: boolean,
	expanded = false,
	skillNames: readonly string[] = [],
	newlyUnlockedDomains?: readonly string[],
): TurnRoute {
	return {
		namedNames: turnNamedNames,
		hint: {
			domains: hint.domains,
			expanded,
			...(newlyUnlockedDomains ? { newlyUnlockedDomains: [...newlyUnlockedDomains] } : {}),
			...(skillNames.length ? { newlyUnlockedSkills: [...skillNames] } : {}),
			details: routeDetails(hint, explicitCapabilityRequest, skillNames),
		},
		...(hint.dispatchTraceId ? { dispatchTraceId: hint.dispatchTraceId } : {}),
		...(hint.suggestedBot ? { suggestedBot: hint.suggestedBot } : {}),
	};
}

/** Keeps at most the latest `drone-route-hint` custom message in model context history. */
export function stripOlderRouteHints<T extends { role?: string; customType?: string }>(
	messages: readonly T[],
): { messages: T[] } | undefined {
	let lastHintIdx = -1;
	let hintCount = 0;
	for (let index = 0; index < messages.length; index += 1) {
		const message = messages[index];
		if (message?.role === "custom" && message.customType === HINT_MESSAGE) {
			lastHintIdx = index;
			hintCount += 1;
		}
	}
	if (hintCount <= 1) return undefined;
	return {
		messages: messages.filter(
			(message, index) =>
				!(message?.role === "custom" && message.customType === HINT_MESSAGE && index !== lastHintIdx),
		),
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
	const desktopControlIntent =
		hasExplicitDesktopControlIntent(prompt) || turn.hint?.details.desktopControlIntent === true;
	if (!turn.hint && !recall?.contextBlock && !explicitReview && !planGuidance) return undefined;
	const parts: string[] = [];
	if (turn.hint && turn.hint.details.source !== "meta" && turn.hint.domains.length > 0) {
		const explicitRequest = turn.hint.details.explicitCapabilityRequest === true;
		const isNamed = turn.hint.details.source === "named";
		const newDomains = turn.hint.newlyUnlockedDomains ?? [];
		const newSkills = turn.hint.newlyUnlockedSkills ?? [];
		const shouldAnnounceDomains =
			turn.hint.domains.length > 0 && (!turn.hint.alreadyExpanded || explicitRequest || isNamed);
		const domainsToAnnounce = newDomains.length ? newDomains : turn.hint.domains;
		const baseContent = shouldAnnounceDomains
			? hintText(domainsOf(domainsToAnnounce), turn.hint.expanded, provider)
			: "";
		const skillsDelta = unlockedSkillsHintBlock(entries, newSkills);
		const mcpLine = mcpHintLine(entries, turn.hint.domains, provider, {
			prompt,
			newlyUnlockedDomains: turn.hint.alreadyExpanded
				? newDomains
				: newDomains.length
					? newDomains
					: turn.hint.domains,
		});
		const confidence =
			typeof turn.hint.details.confidence === "number" ? turn.hint.details.confidence : undefined;
		const botSuggestion = botDispatchSuggestion(turn.hint.domains, confidence, { prompt, canDelegate });
		const hintBlock = [baseContent, skillsDelta, mcpLine, botSuggestion].filter(Boolean).join("\n");
		if (hintBlock) parts.push(hintBlock);
		else if (desktopControlIntent) parts.push(hintText(domainsOf(turn.hint.domains), true, provider));
	} else if (explicitReview) {
		parts.push(explicitReview);
	}
	if (planGuidance) parts.push(planGuidance);
	if (recall?.contextBlock) parts.push(recall.contextBlock);
	if (parts.length === 0) return undefined;
	const details = turn.hint
		? {
				...turn.hint.details,
				...(desktopControlIntent ? { desktopControlIntent: true } : {}),
				...(recall?.projectTags ? { projectTags: recall.projectTags } : {}),
			}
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
