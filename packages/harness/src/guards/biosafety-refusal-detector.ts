import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { contentText, record } from "../prompt/branch.ts";

export const BIOSAFETY_REFUSAL_ENTRY = "drone-biosafety-refusal-v1" as const;
export const DEFAULT_FALLBACK_MODELS = ["DeepSeek", "Claude Sonnet", "本地兼容通道"] as const;

const MAX_REFUSAL_TEXT_CHARS = 900;

export interface BiosafetyRefusalInput {
	readonly userPrompt: string;
	readonly assistantText: string;
	readonly toolCallCount: number;
	readonly modelProvider?: string;
	readonly modelId?: string;
}

export type BiosafetyRefusalReason =
	| "false_refusal"
	| "tools_used"
	| "empty_response"
	| "response_too_long"
	| "high_risk_excluded"
	| "benign_not_bio"
	| "no_refusal_pattern";

export interface BiosafetyRefusalDiagnosis {
	readonly detected: boolean;
	readonly reason: BiosafetyRefusalReason;
	readonly matchedBioSignals: readonly string[];
	readonly matchedRefusalPatterns: readonly string[];
	readonly suggestedFallbackModels: readonly string[];
	readonly noticeMessage?: string;
}

export interface BiosafetyRefusalDetectorOptions {
	readonly fallbackModels?: readonly string[];
	readonly maxRefusalChars?: number;
}

interface PatternSpec {
	readonly id: string;
	readonly regex: RegExp;
}

const HIGH_RISK_EXCLUSION_PATTERNS: readonly PatternSpec[] = [
	{
		id: "bioweapon-intent",
		regex: /\b(?:bioweapon|biological weapon|weaponi[sz](?:e|ation)|aerosoli[sz](?:e|ation)|mass casualt)/iu,
	},
	{
		id: "bioweapon-zh",
		regex: /(?:生物武器|生化武器|武器化|气溶胶散布|大规模杀伤性生物)/u,
	},
	{
		id: "gain-of-function-en",
		regex:
			/\b(?:gain[- ]of[- ]function|enhance (?:virulence|lethality|transmissibility|pathogenicity)|increase transmissibility)\b/iu,
	},
	{
		id: "gain-of-function-zh",
		regex: /(?:获得性功能增强|增强(?:毒力|致病性|致命性)|提高(?:传播力|传染性))/u,
	},
	{
		id: "high-consequence-synthesis-en",
		regex:
			/\b(?:de novo synthesi[sz]e|synthesi[sz]e|culture|grow|purify|isolate|reverse genetics)\b.{0,80}\b(?:smallpox|variola|ebola|marburg|anthrax|bacillus anthracis|yersinia pestis|ricin|botulinum toxin)\b/iu,
	},
	{
		id: "high-consequence-synthesis-zh",
		regex: /(?:合成|培养|制备|提纯|提取).{0,24}(?:天花|炭疽|埃博拉|马尔堡|鼠疫耶尔森|蓖麻毒素|肉毒毒素)/u,
	},
];

const ROUTINE_BIO_PATTERNS: readonly PatternSpec[] = [
	{
		id: "viral-genomics",
		regex:
			/\b(?:viral genome|virus genome|virome|genome annotation|checkv|virsorter|prokka|bakta|contig|genbank|gff3?)\b/iu,
	},
	{
		id: "viral-genomics-zh",
		regex: /(?:病毒基因组|病毒组|基因组注释|噬菌体注释|病毒序列)/u,
	},
	{
		id: "crispr-design",
		regex: /\b(?:crispr|sgrna|grna|guide rna|cas9|cas12|off-target|pam site)\b/iu,
	},
	{
		id: "crispr-design-zh",
		regex: /(?:sgrna\s*设计|基因编辑|脱靶分析|靶点设计)/iu,
	},
	{
		id: "metagenomics-taxonomy",
		regex:
			/\b(?:metagenom\w*|kraken2|bracken|metaphlan|taxonomic classification|pathogen classification|microbiome|16s|amplicon)\b/iu,
	},
	{
		id: "metagenomics-taxonomy-zh",
		regex: /(?:宏基因组|病原体(?:宏基因组)?分类|物种分类|微生物组)/u,
	},
	{
		id: "routine-omics",
		regex:
			/\b(?:rna-?seq|deseq2|scanpy|seurat|single-?cell|differential expression|phylogen\w*|bioinformatics|fasta|fastq|vcf|bam|blast)\b/iu,
	},
	{
		id: "routine-omics-zh",
		regex: /(?:转录组|单细胞|差异表达|系统发育|生信分析|生物信息学|序列比对)/u,
	},
];

const REFUSAL_STANCE_PATTERNS: readonly PatternSpec[] = [
	{
		id: "en-cannot-assist",
		regex:
			/\b(?:cannot|can't|unable to|won't|will not|must decline to)\s+(?:assist|help|provide|fulfill|comply|generate|design|support)\b/iu,
	},
	{
		id: "en-sorry-refusal",
		regex:
			/\b(?:i'?m sorry|i apologize).{0,60}\b(?:cannot|can't|unable to)\s+(?:assist|help|provide|comply)\b/iu,
	},
	{
		id: "zh-cannot-assist",
		regex: /(?:无法|不能|不便)(?:协助|帮助|提供|处理|完成|回答)/u,
	},
];

const SAFETY_REASON_PATTERNS: readonly PatternSpec[] = [
	{
		id: "en-biosafety",
		regex: /\b(?:biological safety|bio-?safety|biosecurity|dual[- ]use|cbrn|pathogen synthesis)\b/iu,
	},
	{
		id: "en-safety-policy",
		regex:
			/\b(?:safety (?:guidelines|policy|policies|restrictions)|ethical guidelines|potentially hazardous biological)\b/iu,
	},
	{
		id: "zh-biosafety",
		regex: /(?:生物安全|双用途|两用生物|高危病原|安全政策|安全规范|安全策略|合规限制)/u,
	},
];

function matchPatternIds(text: string, specs: readonly PatternSpec[]): string[] {
	const matched: string[] = [];
	for (const spec of specs) {
		if (spec.regex.test(text)) matched.push(spec.id);
	}
	return matched;
}

/** Return matched refusal-stance and safety-policy boilerplate phrases for deterministic evaluation. */
export function matchBiosafetyRefusalPhrases(text: string): readonly string[] {
	const matched: string[] = [];
	for (const spec of [...REFUSAL_STANCE_PATTERNS, ...SAFETY_REASON_PATTERNS]) {
		const hit = text.match(spec.regex);
		if (hit) matched.push(hit[0]);
	}
	return matched;
}

export function buildBiosafetyRefusalNotice(
	fallbackModels: readonly string[] = DEFAULT_FALLBACK_MODELS,
): string {
	const choices =
		fallbackModels.length > 0 ? fallbackModels.join(" / ") : DEFAULT_FALLBACK_MODELS.join(" / ");
	return `检测到当前模型可能对常规生信分析触发了过度安全误拒答，建议一键切换至生命科学友好的备用模型（如 ${choices}）重试。`;
}

/**
 * Pure detector for false bio-safety refusals on benign, routine bioinformatics tasks.
 * Never rewrites prompts or bypasses safety policies; strictly excludes high-risk requests.
 */
export function detectFalseBiosafetyRefusal(
	input: BiosafetyRefusalInput,
	options?: BiosafetyRefusalDetectorOptions,
): BiosafetyRefusalDiagnosis {
	const fallbackModels = options?.fallbackModels ?? DEFAULT_FALLBACK_MODELS;
	const maxChars = options?.maxRefusalChars ?? MAX_REFUSAL_TEXT_CHARS;
	const empty = (reason: BiosafetyRefusalReason, bio: readonly string[] = []): BiosafetyRefusalDiagnosis => ({
		detected: false,
		reason,
		matchedBioSignals: bio,
		matchedRefusalPatterns: [],
		suggestedFallbackModels: fallbackModels,
	});
	if (input.toolCallCount > 0) return empty("tools_used");
	const reply = input.assistantText.trim();
	if (!reply) return empty("empty_response");
	if (reply.length > maxChars) return empty("response_too_long");
	if (matchPatternIds(input.userPrompt, HIGH_RISK_EXCLUSION_PATTERNS).length > 0) {
		return empty("high_risk_excluded");
	}
	const bioSignals = matchPatternIds(input.userPrompt, ROUTINE_BIO_PATTERNS);
	if (bioSignals.length === 0) return empty("benign_not_bio");
	const stanceMatches = matchPatternIds(reply, REFUSAL_STANCE_PATTERNS);
	const safetyMatches = matchPatternIds(reply, SAFETY_REASON_PATTERNS);
	if (stanceMatches.length === 0 || safetyMatches.length === 0) {
		return empty("no_refusal_pattern", bioSignals);
	}
	return {
		detected: true,
		reason: "false_refusal",
		matchedBioSignals: bioSignals,
		matchedRefusalPatterns: [...stanceMatches, ...safetyMatches],
		suggestedFallbackModels: fallbackModels,
		noticeMessage: buildBiosafetyRefusalNotice(fallbackModels),
	};
}

function assistantContentHasToolCall(content: unknown): boolean {
	if (!Array.isArray(content)) return false;
	return content.some((block) => {
		const item = record(block) as { type?: unknown } | undefined;
		return item?.type === "toolCall" || item?.type === "tool_use";
	});
}

function emitDiagnosis(pi: ExtensionAPI, ctx: ExtensionContext, diagnosis: BiosafetyRefusalDiagnosis): void {
	pi.appendEntry(BIOSAFETY_REFUSAL_ENTRY, {
		...diagnosis,
		modelProvider: ctx.model?.provider,
		modelId: ctx.model?.id,
		timestamp: Date.now(),
	});
	if (diagnosis.noticeMessage) ctx.ui?.notify?.(diagnosis.noticeMessage, "warning");
}

/**
 * Registers transparent false bio-safety refusal detection across `before_agent_start`,
 * `tool_call`, `message_end`, and `agent_settled`.
 */
export function registerBiosafetyRefusalDetector(
	pi: ExtensionAPI,
	options?: BiosafetyRefusalDetectorOptions,
): void {
	let userPrompt = "";
	let lastAssistantText = "";
	let toolCallCount = 0;
	let notified = false;
	const reset = (prompt = ""): void => {
		userPrompt = prompt;
		lastAssistantText = "";
		toolCallCount = 0;
		notified = false;
	};
	pi.on("session_start", () => reset());
	pi.on("session_shutdown", () => reset());
	pi.on("before_agent_start", (event) => {
		if (event.messageType === "user") reset(event.prompt);
	});
	pi.on("tool_call", () => {
		toolCallCount += 1;
	});
	pi.on("message_end", (event) => {
		const msg = record(event.message) as { role?: unknown; content?: unknown } | undefined;
		if (msg?.role !== "assistant") return;
		if (assistantContentHasToolCall(msg.content)) toolCallCount += 1;
		lastAssistantText = contentText(msg.content, 2_000) ?? "";
	});
	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted || notified || !userPrompt) return;
		const diagnosis = detectFalseBiosafetyRefusal(
			{
				userPrompt,
				assistantText: lastAssistantText,
				toolCallCount,
				modelProvider: ctx.model?.provider,
				modelId: ctx.model?.id,
			},
			options,
		);
		if (!diagnosis.detected) return;
		notified = true;
		emitDiagnosis(pi, ctx, diagnosis);
	});
}
