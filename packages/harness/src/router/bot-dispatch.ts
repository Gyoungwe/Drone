interface BotDispatchRoute {
	readonly botId: string;
	readonly playbook: string;
}

/** Maps routed capability domain IDs to specialist bot playbooks (suggestion only; never auto-dispatches). */
const DOMAIN_TO_BOT_ROUTE: Readonly<Record<string, BotDispatchRoute>> = {
	"literature-web": { botId: "literature", playbook: "literature-quick-check" },
	"knowledge-base": { botId: "knowledge", playbook: "knowledge-search-check" },
	"single-cell-omics": { botId: "analysis", playbook: "differential-expression" },
	genomics: { botId: "analysis", playbook: "evidence-flywheel" },
	"writing-review": { botId: "review", playbook: "result-review" },
};

export const AVAILABLE_BOT_ROUTES = [
	...new Set(Object.values(DOMAIN_TO_BOT_ROUTE).map((r) => `${r.botId}/${r.playbook}`)),
].join(", ");

/** Maps routed capability domain IDs to a canonical `botId/playbook` route string, or `"none"`. */
export function domainToBotRoute(domains: readonly string[]): string {
	for (const domain of domains) {
		const route = DOMAIN_TO_BOT_ROUTE[domain];
		if (route) return `${route.botId}/${route.playbook}`;
	}
	return "none";
}

const EXPLICIT_REVIEW_RE =
	/(?:(?:派|委派|叫|让|请|安排|启动|提交|交给|delegate|dispatch|ask|have)\s*.{0,16}(?:(?<!(?:literature|systematic|scoping|narrative|peer)\s+)review(?:\s*bot)?|审核|复核|终审|审查|独立核验)|(?:review\s*bot|审核\s*bot|复核\s*bot|终审|plan-conformance|result-review|独立(?:审核|复核|审查|核验)))/iu;

const NEGATED_REVIEW_RE =
	/(?:(?:暂|先)?不(?:审核|复核|终审|审查|核验)|(?:不需要|不用|不要|别|无需|暂不|先不|不(?:派|委派|叫|让|启动|进行|做)|没必要|暂缓|暂停|取消|跳过|不必|skip|no need(?:\s+to)?|don['’]?t|do not|never|avoid|without)\s*(?:再|去|派|委派|叫|让|启动|进行|做|run|dispatch|delegate)?\s*.{0,16}(?:review(?:\s*bot)?|审核|复核|终审|审查|核验))/iu;

const QUOTED_ONLY_RE = /^[\s"'`“”‘’「」『』<>（）()]+$/u;

function stripQuotedSegments(text: string): string {
	return text
		.replaceAll(/```[\s\S]*?```/gu, " ")
		.replaceAll(/^\s*>.*$/gmu, " ")
		.replaceAll(/`[^`]*`/gu, " ")
		.replaceAll(/["“「『][^"”」』\n]{1,400}["”」』]/gu, " ")
		.replaceAll(/(^|[\s(（[【,:：;；])['‘][^'’\n]{1,400}['’](?=$|[\s)）\]】,.，。:：;；!?！？])/gu, "$1 ");
}

/**
 * Detects an explicit user request to delegate review/verification to the read-only `review` bot,
 * excluding negations ("不要审核", "don't review") and quoted mentions.
 */
export function isExplicitReviewRequest(prompt: string): boolean {
	const cleaned = stripQuotedSegments(prompt).trim();
	if (!cleaned || QUOTED_ONLY_RE.test(cleaned)) return false;
	if (NEGATED_REVIEW_RE.test(cleaned)) return false;
	return EXPLICIT_REVIEW_RE.test(cleaned);
}

/**
 * Returns a direct one-step advisory action when the user explicitly requests review in a
 * delegation-capable main session (so the model calls already-active `subagent` directly without
 * wasting a `tool_search` on `subagent`).
 */
export function explicitReviewDispatchSuggestion(prompt: string, canDelegate: boolean): string | undefined {
	if (!canDelegate || !isExplicitReviewRequest(prompt)) return undefined;
	return 'Explicit review requested: `subagent` is already active (do not call `tool_search` for `subagent`). Dispatch the read-only `review` bot directly via `subagent` (`bot: "review"`, `playbook: "result-review"` or `"plan-conformance"`, `review_files` listing the frozen plan/scripts/outputs, `waitMode: "async"`).';
}

/** Returns a short advisory suggestion when routed domains match a specialist bot playbook. */
export function botDispatchSuggestion(
	domains: readonly string[],
	confidence?: number,
	options?: { prompt?: string; canDelegate?: boolean },
): string | undefined {
	if (options?.prompt && options.canDelegate) {
		const explicit = explicitReviewDispatchSuggestion(options.prompt, options.canDelegate);
		if (explicit) return explicit;
	}
	for (const domain of domains) {
		const route = DOMAIN_TO_BOT_ROUTE[domain];
		if (!route) continue;
		const conf = typeof confidence === "number" ? ` (confidence ${confidence.toFixed(2)})` : "";
		return `Routing suggestion: consider delegating to the ${route.botId} bot with playbook ${route.playbook}${conf}. This is only a suggestion and nothing has been dispatched; decide yourself, and if you delegate, follow the main-delegate playbook.`;
	}
	return undefined;
}
