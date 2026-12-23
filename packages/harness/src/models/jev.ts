import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
	DOMAINS,
	hasReferentialCue,
	isMetaConversation,
	matchIntentGate,
	stripNegatedClauses,
} from "@gyoungwe/drone-contracts";
import { stripCapabilityInstructions } from "../router/route-carry.ts";
import { scrub } from "./scrub.ts";
import type { ModelSettings } from "./settings.ts";

export { mapPool } from "./map-pool.ts";

/** One choice question over already-scrubbed state; undefined when the service fails, times out or is offline. */
export type Classifier = (
	state: Readonly<Record<string, string>>,
	question: { instructions: string; criteria: Record<string, string> },
) => Promise<{ choice: string; confidence: number } | undefined>;

export interface JevAccess {
	classify: Classifier;
	/** `provider/model`; part of every cache key, so switching models re-asks. */
	model: string;
}

const JEV_TIMEOUT_MS = 8_000;
const NAME_LIMIT = 200;
const DESCRIPTION_LIMIT = 1_000;
/** D4: the user's sentence is cut to this before it leaves. */
export const TURN_TEXT_LIMIT = 2_000;
/** Short referential utterances below this length may include a bounded previous user intent excerpt. */
const SHORT_TURN_CONTEXT_THRESHOLD = 80;
/** Hard cap for the previous user intent excerpt appended to short referential follow-ups (no files/memory). */
export const PREVIOUS_USER_INTENT_LIMIT = 80;
const NO_DOMAIN = "none";

/**
 * Jev through Pi's model registry. Off (undefined) unless the user supplied a key: the host's answer, or Pi's
 * own credentials for the provider in plain Pi. The key goes per request; nothing is cached here.
 */
export async function createJev(
	registry: ModelRegistry,
	settings: ModelSettings,
): Promise<JevAccess | undefined> {
	const ref = settings.jev;
	if (!ref) return undefined;
	const model = registry.findOfType("classifier", ref.provider, ref.model);
	if (!model) return undefined;
	const apiKey = ref.apiKey ?? (await registry.getApiKeyForProvider(ref.provider));
	if (!apiKey) return undefined;
	const classify: Classifier = async (state, question) => {
		const result = await registry.classify(
			model,
			{ state: { ...state }, questions: { domain: { type: "choice", ...question } } },
			{ apiKey, signal: AbortSignal.timeout(JEV_TIMEOUT_MS) },
		);
		const answer = result.stopReason === "stop" ? result.answers.domain : undefined;
		return answer?.type === "choice" ? { choice: answer.choice, confidence: answer.confidence } : undefined;
	};
	return { classify, model: `${ref.provider}/${ref.resolvedModel ?? ref.model}` };
}

function domainCriteria(): Record<string, string> {
	const boundaries: Record<string, string> = {
		"single-cell-omics": "单细胞、scRNA-seq 与转录组分析；一般基因组任务归 genomics。",
		genomics: "基因组、序列、变异、进化与宏基因组分析。",
		"chem-protein-drug": "化学、蛋白质组、分子结构、药物发现与分子模拟。",
		"stats-ml": "统计检验、回归、机器学习、聚类与预测建模。",
		"imaging-medical": "医学影像、临床数据、显微图像与诊断研究。",
		"physics-geo-materials": "物理、地理信息、遥感、材料、天文与气候研究。",
		"data-compute": "数据整理与计算管线，含远程主机、SSH、HPC 上的生信计算。",
		"figures-presentation": "科研图表的绘制、美化、配色、排版，以及 PPT/幻灯片。",
		"literature-web": "文献发现、联网搜索、综述与引用核验。",
		"bio-databases": "NCBI、UniProt 等生物数据库查询与序列获取。",
		"writing-review": "论文写作、学术润色、翻译、审稿与回复审稿意见。",
		"research-planning": "研究问题、假设、选题、实验设计与研究计划。",
		"lab-engineering": "实验室自动化、实验记录、仪器与实验平台工程。",
		"knowledge-base": "知识库、Zotero、Obsidian、Wiki 与项目记忆管理。",
		"external-apps": "对 Slack、Notion、飞书、浏览器等外部办公或第三方 App 执行操作。",
	};
	return Object.fromEntries(DOMAINS.map((domain) => [domain.id, boundaries[domain.id] ?? domain.name]));
}

/** Whitelist for entry classification: kind, name and description, scrubbed. Bodies never leave. */
export function entryState(entry: {
	kind: string;
	name: string;
	description: string;
}): Record<string, string> {
	return {
		kind: entry.kind,
		name: scrub(entry.name, NAME_LIMIT),
		description: scrub(entry.description, DESCRIPTION_LIMIT),
	};
}

export const ENTRY_QUESTION = {
	instructions:
		"Which research capability domain does this assistant capability (a skill, tool, MCP server or connector) belong to?",
	criteria: domainCriteria(),
};

const TURN_QUESTION = {
	instructions:
		"Choose the domain needed for the user's message. Use none for concept-definition questions, small talk, or discussion of goals, task status, and process (for example, ‘MPR是什么’ or ‘下一步做什么’). Remote SSH/HPC research compute is data-compute; external-app operations are external-apps.",
	criteria: {
		...domainCriteria(),
		[NO_DOMAIN]: "概念定义短问、闲聊、目标/任务状态和流程元对话，例如：MPR是什么、下一步做什么。",
	},
};

/**
 * Builds the scrubbed outbound `message` for Jev turn routing.
 * Strict data-egress boundary: never includes file contents, sample data, assistant output, or memory.
 * Only short referential utterances (not hitting Intent Gate) receive a bounded <= 80-char prior excerpt.
 */
export function buildTurnRoutingMessage(text: string, previousUserText?: string): string {
	const cleaned = stripCapabilityInstructions(text).text;
	if (!cleaned.trim()) return "";
	if (isMetaConversation(cleaned) || matchIntentGate(cleaned)) return scrub(cleaned, TURN_TEXT_LIMIT);
	if (cleaned.length >= SHORT_TURN_CONTEXT_THRESHOLD) return scrub(cleaned, TURN_TEXT_LIMIT);
	const current = scrub(stripNegatedClauses(cleaned), TURN_TEXT_LIMIT);
	if (!current) return "";
	if (!previousUserText || !hasReferentialCue(cleaned)) {
		return current;
	}
	const previous = scrub(
		stripNegatedClauses(stripCapabilityInstructions(previousUserText).text),
		PREVIOUS_USER_INTENT_LIMIT,
	);
	if (!previous || previous === current) return current;
	return `Current turn (primary): ${current}\nPrior turn context (secondary, ignore if topic changed): ${previous}`;
}

export interface TurnClassificationDetail {
	readonly domain: string | null;
	readonly confidence: number;
	readonly belowThreshold: boolean;
	readonly model: string;
}

/** D4 fallback with raw confidence details for corpus capture (preserves gray-zone below-threshold samples). */
export async function classifyTurnDetailed(
	jev: JevAccess,
	text: string,
	threshold: number,
	previousUserText?: string,
): Promise<TurnClassificationDetail | undefined> {
	const message = buildTurnRoutingMessage(text, previousUserText);
	if (!message) return undefined;
	const question = jev.model.startsWith("laya-local/")
		? {
				...TURN_QUESTION,
				criteria: {
					...TURN_QUESTION.criteria,
					"data-compute":
						"Write Python or R code, run local software, execute bioinformatics tools such as Biopython, calculate sequence properties. 编写代码、运行软件、执行脚本或生信计算。",
					"literature-web": "文献发现、联网搜索、检索综述与 DOI 引用核验。",
				},
			}
		: TURN_QUESTION;
	const answer = await jev.classify({ message }, question);
	if (!answer) return undefined;
	const belowThreshold = answer.confidence < threshold;
	if (answer.choice === NO_DOMAIN) {
		return { domain: null, confidence: answer.confidence, belowThreshold, model: jev.model };
	}
	return DOMAINS.some((domain) => domain.id === answer.choice)
		? { domain: answer.choice, confidence: answer.confidence, belowThreshold, model: jev.model }
		: undefined;
}

/** D4 fallback: only the user's own sentence (plus a <=180-char prior user intent excerpt for short follow-ups) is sent. */
export async function classifyTurn(
	jev: JevAccess,
	text: string,
	threshold: number,
	previousUserText?: string,
): Promise<{ domain: string | null; confidence: number } | undefined> {
	const detail = await classifyTurnDetailed(jev, text, threshold, previousUserText);
	if (!detail || detail.belowThreshold) return undefined;
	return { domain: detail.domain, confidence: detail.confidence };
}
