import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { type SummaryCompletion, summaryCompleter } from "../briefs/service.ts";
import type { ModelRef, ModelSettings } from "../models/settings.ts";
import { extractMemoryProposalDraft } from "./recall-telemetry.ts";
import { doubleScrubRecall } from "./recall-types.ts";

export const MEMORY_PROPOSAL_SUMMARY_TIMEOUT_MS = 20_000;
const MAX_TITLE_CHARS = 60;
const MAX_CONTENT_CHARS = 1_800;
/**
 * 输出 token 预算须覆盖「标题 + 1800 字正文 + JSON 转义」：CJK 约 1–1.5 token/字，
 * 预算不足时模型以 stopReason=length 截断出残缺 JSON，整段总结被丢弃只剩兜底草稿。
 */
export const MEMORY_PROPOSAL_MAX_TOKENS = Math.ceil((MAX_TITLE_CHARS + MAX_CONTENT_CHARS) * 1.5) + 200;
const MAX_BULLETS = 8;
const MAX_CONTENT_LINES = 16;

const TINY_OR_CLASSIFIER_PROVIDERS = new Set(["laya-local", "typesafe"]);
const TINY_OR_CLASSIFIER_MODEL_RE = /(?:^|[-_/.:])(jev|laya|0\.[568]b|1\.?5b|bool|classifier)(?:$|[-_/.:])/iu;

export interface MemoryProposalDraft {
	readonly suggestedTitle?: string;
	readonly suggestedContent?: string;
}

export interface SummarizeMemoryProposalInput {
	readonly userPrompt: string;
	readonly assistantSummary: string;
	readonly toolsUsed?: readonly string[];
	readonly worthMemory: boolean;
	readonly worthVault: boolean;
}

export interface SummarizeMemoryProposalOptions {
	readonly complete?: SummaryCompletion;
	readonly fallbackModel?: ModelRef;
	readonly timeoutMs?: number;
}

const SYSTEM_PROMPT = [
	"You distill a completed agent turn into a high-signal, standalone memory/knowledge note that a future session can reuse directly without reading the original conversation.",
	"Follow the user's primary language (Chinese if the user wrote Chinese, English if English).",
	'Return strict JSON only: {"suggestedTitle":"...","suggestedContent":"..."}',
	"Rules:",
	`- suggestedTitle: one specific, actionable conclusion, preference, rule, or pitfall (<= ${MAX_TITLE_CHARS} chars, no surrounding quotes or markdown headings).`,
	`- suggestedContent: structured Markdown (up to ${MAX_BULLETS} bullet points using "- ", optionally grouped under short "### " headings, <= ${MAX_CONTENT_CHARS} chars total) covering:`,
	"  1. Core conclusion, decision, rule, or verified finding;",
	"  2. Concrete context, exact parameters, thresholds, file paths, commands, or experimental/code evidence;",
	"  3. Scope, boundary conditions, pitfalls to avoid, or next-time action guidance.",
	'- Never write vague filler (e.g. "completed the analysis" or "fixed the bug") and never copy raw chat transcript verbatim.',
	"- Never include secrets, API keys, tokens, passwords, or private credential paths.",
].join("\n");

function clampChars(text: string, maxChars: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= maxChars) return trimmed;
	return `${trimmed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function sanitizeTitle(raw: string): string {
	const scrubbed = doubleScrubRecall(
		raw
			.replaceAll(/^["'`#*-\s]+/g, "")
			.replaceAll(/["'`]+$/g, "")
			.replaceAll(/\s+/g, " "),
		MAX_TITLE_CHARS + 12,
	);
	return clampChars(scrubbed, MAX_TITLE_CHARS);
}

function sanitizeContent(raw: string): string {
	const result: string[] = [];
	let bulletCount = 0;
	for (const rawLine of raw.split(/\r?\n/u)) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		const headingMatch = trimmed.match(/^(#{2,4})\s+(.+)$/u);
		if (headingMatch?.[2]) {
			const heading = doubleScrubRecall(headingMatch[2].replaceAll(/\s+/g, " "), 120);
			if (heading) result.push(`### ${heading}`);
		} else {
			if (bulletCount >= MAX_BULLETS) continue;
			const body = trimmed.replace(/^(?:[-*•]|\d+[.)])\s+/u, "").trim();
			const scrubbed = doubleScrubRecall(body.replaceAll(/\s+/g, " "), MAX_CONTENT_CHARS);
			if (!scrubbed) continue;
			result.push(`- ${scrubbed}`);
			bulletCount += 1;
		}
		if (result.length >= MAX_CONTENT_LINES) break;
	}
	if (result.length === 0) return "";
	return clampChars(result.join("\n"), MAX_CONTENT_CHARS);
}

function parseJsonPayload(raw: string): { title?: string; content?: string } | null {
	const unfenced = raw
		.trim()
		.replace(/^```(?:json)?\s*/iu, "")
		.replace(/\s*```$/u, "")
		.trim();
	const start = unfenced.indexOf("{");
	const end = unfenced.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		const parsed = JSON.parse(unfenced.slice(start, end + 1)) as Record<string, unknown>;
		const title =
			typeof parsed.suggestedTitle === "string"
				? parsed.suggestedTitle
				: typeof parsed.title === "string"
					? parsed.title
					: undefined;
		const contentValue = parsed.suggestedContent ?? parsed.content ?? parsed.bullets;
		const content =
			typeof contentValue === "string"
				? contentValue
				: Array.isArray(contentValue)
					? contentValue.filter((item): item is string => typeof item === "string").join("\n")
					: undefined;
		return { title, content };
	} catch {
		return null;
	}
}

function parseTwoSectionPayload(raw: string): { title?: string; content?: string } | null {
	const titleMatch = raw.match(/(?:^|\n)\s*(?:TITLE|标题)\s*[:：]\s*(.+)/iu);
	const contentMatch = raw.match(/(?:^|\n)\s*(?:CONTENT|SUMMARY|要点|内容)\s*[:：]\s*([\s\S]+)/iu);
	if (!titleMatch?.[1] && !contentMatch?.[1]) return null;
	return { title: titleMatch?.[1]?.trim(), content: contentMatch?.[1]?.trim() };
}

export function parseMemoryProposalSummary(raw: string): MemoryProposalDraft | null {
	const parsed = parseJsonPayload(raw) ?? parseTwoSectionPayload(raw);
	if (!parsed) return null;
	const suggestedTitle = parsed.title ? sanitizeTitle(parsed.title) : "";
	const suggestedContent = parsed.content ? sanitizeContent(parsed.content) : "";
	if (!suggestedTitle || !suggestedContent) return null;
	return { suggestedTitle, suggestedContent };
}

function buildUserPrompt(input: SummarizeMemoryProposalInput): string {
	const targets = [input.worthMemory ? "MEMORY.md" : "", input.worthVault ? "Knowledge Vault" : ""]
		.filter(Boolean)
		.join(" + ");
	const userPart = doubleScrubRecall(input.userPrompt, 1_200);
	const assistantPart = doubleScrubRecall(input.assistantSummary, 4_000);
	const toolsPart = doubleScrubRecall((input.toolsUsed ?? []).join(", "), 400);
	return [
		`Target: ${targets || "MEMORY.md"}`,
		`User request: ${userPart || "(empty)"}`,
		`Assistant outcome: ${assistantPart || "(empty)"}`,
		...(toolsPart ? [`Tools used: ${toolsPart}`] : []),
	].join("\n");
}

function isTinyOrClassifierModel(ref: ModelRef): boolean {
	if (TINY_OR_CLASSIFIER_PROVIDERS.has(ref.provider.toLowerCase())) return true;
	return TINY_OR_CLASSIFIER_MODEL_RE.test(ref.model);
}

function resolveCandidateCompleters(
	registry: ModelRegistry | undefined,
	settings: ModelSettings,
	options?: SummarizeMemoryProposalOptions,
): SummaryCompletion[] {
	if (options?.complete) return [options.complete];
	if (!registry || typeof registry.find !== "function") return [];
	const refs = [settings.summary, options?.fallbackModel].filter((ref): ref is ModelRef =>
		Boolean(ref?.provider && ref?.model),
	);
	const seen = new Set<string>();
	const completers: SummaryCompletion[] = [];
	for (const ref of refs) {
		const key = `${ref.provider}/${ref.model}`;
		if (seen.has(key) || isTinyOrClassifierModel(ref)) continue;
		seen.add(key);
		const foundModel = registry.find(ref.provider, ref.model);
		if (!foundModel) continue;
		completers.push(summaryCompleter(registry, ref));
	}
	return completers;
}

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	// Attach rejection handler so a rejection arriving after timeout never triggers unhandledRejection.
	const safePromise = promise.catch(() => null);
	try {
		return await Promise.race([
			safePromise,
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), Math.max(1, timeoutMs));
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Distills a memory proposal into a structured standalone note.
 * Resolution order: explicit override → Settings › summary → active session model (excluding tiny/boolean classifiers) → extractMemoryProposalDraft.
 */
export async function summarizeMemoryProposal(
	registry: ModelRegistry | undefined,
	settings: ModelSettings,
	input: SummarizeMemoryProposalInput,
	options?: SummarizeMemoryProposalOptions,
): Promise<MemoryProposalDraft> {
	const fallback = () => extractMemoryProposalDraft(input.userPrompt, input.assistantSummary);
	const completers = resolveCandidateCompleters(registry, settings, options);
	if (completers.length === 0) return fallback();
	const timeoutMs = options?.timeoutMs ?? MEMORY_PROPOSAL_SUMMARY_TIMEOUT_MS;
	const userPrompt = buildUserPrompt(input);
	for (const complete of completers) {
		try {
			const raw = await runWithTimeout(
				complete(SYSTEM_PROMPT, userPrompt, MEMORY_PROPOSAL_MAX_TOKENS),
				timeoutMs,
			);
			const parsed = raw ? parseMemoryProposalSummary(raw) : null;
			if (parsed) return parsed;
		} catch {
			// Try next candidate model or fall back cleanly.
		}
	}
	return fallback();
}
