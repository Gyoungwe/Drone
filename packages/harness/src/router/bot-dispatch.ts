import { matchIntentGate } from "@gyoungwe/drone-contracts";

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
};

export const AVAILABLE_BOT_ROUTES = [
	...new Set([
		...Object.values(DOMAIN_TO_BOT_ROUTE).map((r) => `${r.botId}/${r.playbook}`),
		"review/result-review",
	]),
].join(", ");

const DRAFTING_NEW_DOC_RE =
	/(?:撰写|起草|写一?份|写一?篇|按.{0,12}格式写|基金申请|研究计划书?|不含结果|润色全文|改写|\b(?:draft|write\s{1,4}(?:(?:a|the)\s{1,4})?(?:grant|proposal|plan|manuscript|section))\b)/iu;

const EXPLICIT_FLYWHEEL_RE =
	/(?:(?:跑|进行|做|启动|执行)(?:一遍|一次)?(?:证据)?飞轮|\bevidence[- ]?flywheel\b)/iu;

function isActionableReviewCleaned(cleaned?: string): boolean {
	if (!cleaned || NEGATED_REVIEW_RE.test(cleaned) || DRAFTING_NEW_DOC_RE.test(cleaned)) return false;
	return REVIEW_DELIVERABLE_CUE_RE.test(cleaned) && !PURE_QA_QUESTION_RE.test(cleaned);
}

/** Maps routed capability domain IDs to a canonical `botId/playbook` route string, or `"none"`. */
export function domainToBotRoute(domains: readonly string[], prompt?: string): string {
	const cleaned = prompt ? stripQuotedSegments(prompt).trim() : undefined;
	if (cleaned && EXPLICIT_FLYWHEEL_RE.test(cleaned)) return "analysis/evidence-flywheel";
	if (domains.includes("writing-review") && isActionableReviewCleaned(cleaned)) return "review/result-review";
	for (const domain of domains) {
		const route = DOMAIN_TO_BOT_ROUTE[domain];
		if (route) return `${route.botId}/${route.playbook}`;
	}
	return "none";
}

const EXPLICIT_REVIEW_RE =
	/(?:(?:派|委派|叫|让|请|安排|启动|提交|交给|delegate|dispatch|ask|have)\s{0,4}.{0,16}(?:(?<!(?:literature|systematic|scoping|narrative|peer)\s+)review(?:\s{0,4}bot)?|审核|复核|终审|审查|独立核验)|(?:review\s{0,4}bot|审核\s{0,4}bot|复核\s{0,4}bot|终审|plan-conformance|result-review|独立(?:审核|复核|审查|核验)))/iu;

const NEGATED_REVIEW_RE =
	/(?:(?:暂|先)?不(?:审核|复核|终审|审查|核验)|(?:不需要|不用|不要|别|无需|暂不|先不|不(?:派|委派|叫|让|启动|进行|做)|没必要|暂缓|暂停|取消|跳过|不必|skip|no need(?:\s{1,4}to)?|don['’]?t|do not|never|avoid|without)(?:\s{0,4}(?:再|去|派|委派|叫|让|启动|进行|做|run|dispatch|delegate))?\s{0,4}.{0,16}(?:review(?:\s{0,4}bot)?|审核|复核|终审|审查|核验))/iu;

const QUOTED_ONLY_RE = /^[\s"'`“”‘’「」『』<>（）()]+$/u;

function stripQuotedSegments(text: string): string {
	return text
		.replaceAll(/```[\s\S]*?```/gu, " ")
		.replaceAll(/^[ \t\f\v]*>[^\r\n]*$/gmu, " ")
		.replaceAll(/`[^`]*`/gu, " ")
		.replaceAll(/["“「『][^"”」』\n]{1,400}["”」』]/gu, " ")
		.replaceAll(/(^|[\s(（[【,:：;；])['‘][^'’\n]{1,400}['’](?=$|[\s)）\]】,.，。:：;；!?！？])/gu, "$1 ");
}

function isExplicitReviewCleaned(cleaned: string): boolean {
	if (!cleaned || QUOTED_ONLY_RE.test(cleaned)) return false;
	if (NEGATED_REVIEW_RE.test(cleaned)) return false;
	return EXPLICIT_REVIEW_RE.test(cleaned);
}

/**
 * Detects an explicit user request to delegate review/verification to the read-only `review` bot,
 * excluding negations ("不要审核", "don't review") and quoted mentions.
 */
export function isExplicitReviewRequest(prompt: string): boolean {
	return isExplicitReviewCleaned(stripQuotedSegments(prompt).trim());
}

const EXPLICIT_REVIEW_SUGGESTION =
	'Explicit review requested: `subagent` is already active (do not call `tool_search` for `subagent`). Dispatch the read-only `review` bot directly via `subagent` (`bot: "review"`, `playbook: "result-review"` or `"plan-conformance"`, `review_files` listing the frozen plan/scripts/outputs, `waitMode: "async"`).';

/**
 * Returns a direct one-step advisory action when the user explicitly requests review in a
 * delegation-capable main session (so the model calls already-active `subagent` directly without
 * wasting a `tool_search` on `subagent`).
 */
export function explicitReviewDispatchSuggestion(prompt: string, canDelegate: boolean): string | undefined {
	if (!canDelegate || matchIntentGate(prompt) || !isExplicitReviewRequest(prompt)) return undefined;
	return EXPLICIT_REVIEW_SUGGESTION;
}

/** Minimum routing confidence required before suggesting specialist bot delegation. */
export const BOT_DISPATCH_MIN_CONFIDENCE = 0.85;

const SHORT_DIRECT_QUERY_MAX_CHARS = 30;

const MULTI_STEP_WORK_CUE_RE =
	/(?:(?:帮我|请)?(?:做|跑|执行|进行|启动)(?:一遍|一次|个)?(?:.{0,8}(?:分析|差异|聚类|富集|建模|综述|审稿|复核|终审|核验|流程|管线|脚本|实验|飞轮))|(?:帮我|请|帮忙)(?:审稿|审核|复核|终审|审查|核验|分析|润色|撰写|起草)|撰写|起草|润色全文|系统综述|文献调研|独立(?:审核|复核|终审|核验)|逐条(?:修改意见|审稿|核对)|\b(?:run|execute|perform|conduct|draft|write|audit|verify|analy[sz]e|(?<!(?:a|an|the|literature|systematic|scoping|narrative|peer)\s+)review)\b.{0,24}\b(?:analysis|pipeline|workflow|review|audit|manuscript|paper|papers|draft|report|results?|outputs?|dataset|data|code|scripts?|benchmark)\b)/iu;

const REVIEW_DELIVERABLE_CUE_RE =
	/(?:审稿|审核|复核|终审|审查|核验|逐条核对|checklist|\baudit\b|\bverify\b|\b(?<!(?:literature|systematic|scoping|narrative|peer)\s+)review\b.{0,24}\b(?:result|results|output|outputs|plan|script|scripts|manuscript|paper|papers|draft|table|figure|report|code|deliverable)\b)/iu;

const PURE_QA_QUESTION_RE =
	/(?:是什么|为什么|怎么理解|有什么区别|有哪些|在哪(?:里|儿)?|什么路径|什么状态|进度(?:如何|怎么样)|多少|\b(?:what|why|where|when|who|which)\s+(?:is|are|was|were)\b)/iu;

function isShortDirectCleaned(cleaned: string): boolean {
	if (!cleaned || cleaned.length > SHORT_DIRECT_QUERY_MAX_CHARS) return false;
	if (MULTI_STEP_WORK_CUE_RE.test(cleaned)) return false;
	if (PURE_QA_QUESTION_RE.test(cleaned)) return true;
	return true;
}

/**
 * Returns true when a prompt is a short direct Q&A / status / path lookup (`<= 30` chars)
 * without explicit multi-step analysis, review, or writing cues.
 */
export function isShortDirectQuery(prompt: string): boolean {
	return isShortDirectCleaned(stripQuotedSegments(prompt).trim());
}

/** Returns a short advisory suggestion when routed domains match a specialist bot playbook. */
export function botDispatchSuggestion(
	domains: readonly string[],
	confidence?: number,
	options?: { prompt?: string; canDelegate?: boolean },
): string | undefined {
	const prompt = options?.prompt;
	const gated = prompt ? Boolean(matchIntentGate(prompt)) : false;
	const cleaned = prompt ? stripQuotedSegments(prompt).trim() : undefined;
	if (cleaned !== undefined && options?.canDelegate && !gated && isExplicitReviewCleaned(cleaned)) {
		return EXPLICIT_REVIEW_SUGGESTION;
	}
	if (typeof confidence !== "number" || confidence < BOT_DISPATCH_MIN_CONFIDENCE) return undefined;
	if (cleaned !== undefined && (gated || isShortDirectCleaned(cleaned))) return undefined;
	const conf = ` (confidence ${confidence.toFixed(2)})`;
	const formatSuggestion = (botId: string, playbook: string) =>
		`Routing suggestion: consider delegating to the ${botId} bot with playbook ${playbook}${conf}. This is only a suggestion and nothing has been dispatched; decide yourself, and if you delegate, follow the main-delegate playbook.`;
	if (cleaned && EXPLICIT_FLYWHEEL_RE.test(cleaned)) {
		return formatSuggestion("analysis", "evidence-flywheel");
	}
	for (const domain of domains) {
		if (domain === "writing-review") {
			if (isActionableReviewCleaned(cleaned)) return formatSuggestion("review", "result-review");
			continue;
		}
		const route = DOMAIN_TO_BOT_ROUTE[domain];
		if (route) return formatSuggestion(route.botId, route.playbook);
	}
	return undefined;
}
