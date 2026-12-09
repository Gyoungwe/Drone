import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { type SummaryCompletion, summaryCompleter } from "../briefs/service.ts";
import type { ModelSettings } from "../models/settings.ts";
import { extractMemoryProposalDraft } from "./recall-telemetry.ts";
import { doubleScrubRecall } from "./recall-types.ts";

export const MEMORY_PROPOSAL_SUMMARY_TIMEOUT_MS = 8_000;
const MEMORY_PROPOSAL_MAX_TOKENS = 280;
const MAX_TITLE_CHARS = 40;
const MAX_CONTENT_CHARS = 320;
const MAX_BULLETS = 3;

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
	readonly timeoutMs?: number;
}

const SYSTEM_PROMPT = [
	"You distill a completed agent turn into a concise memory proposal card for the user to approve or reject.",
	"Follow the user's primary language (Chinese if the user wrote Chinese, English if English).",
	'Return strict JSON only: {"suggestedTitle":"...","suggestedContent":"- ...\\n- ..."}',
	`Rules:`,
	`- suggestedTitle: one clear conclusion, preference, rule, or pitfall (<= ${MAX_TITLE_CHARS} chars, no quotes/markdown).`,
	`- suggestedContent: 1 to ${MAX_BULLETS} concise bullet lines starting with "- " stating what was decided/discovered and why it matters next time (<= ${MAX_CONTENT_CHARS} chars total).`,
	"- Never copy raw chat transcript verbatim, never include secrets, tokens, or file paths with credentials.",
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
	const lines = raw
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(0, MAX_BULLETS)
		.map((line) => {
			const body = line.replace(/^(?:[-*•]|\d+[.)])\s+/u, "").trim();
			const scrubbed = doubleScrubRecall(body.replaceAll(/\s+/g, " "), MAX_CONTENT_CHARS);
			return scrubbed ? `- ${scrubbed}` : "";
		})
		.filter(Boolean);
	if (lines.length === 0) return "";
	return clampChars(lines.join("\n"), MAX_CONTENT_CHARS);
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
	const userPart = doubleScrubRecall(input.userPrompt, 600);
	const assistantPart = doubleScrubRecall(input.assistantSummary, 1_000);
	const toolsPart = doubleScrubRecall((input.toolsUsed ?? []).join(", "), 200);
	return [
		`Target: ${targets || "MEMORY.md"}`,
		`User request: ${userPart || "(empty)"}`,
		`Assistant outcome: ${assistantPart || "(empty)"}`,
		...(toolsPart ? [`Tools used: ${toolsPart}`] : []),
	].join("\n");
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
 * Uses the configured lightweight summary model (Settings › summary) to distill a memory proposal
 * into a concise title + 1–3 bullet takeaways. Always falls back cleanly to extractMemoryProposalDraft.
 */
export async function summarizeMemoryProposal(
	registry: ModelRegistry | undefined,
	settings: ModelSettings,
	input: SummarizeMemoryProposalInput,
	options?: SummarizeMemoryProposalOptions,
): Promise<MemoryProposalDraft> {
	const fallback = () => extractMemoryProposalDraft(input.userPrompt, input.assistantSummary);
	const complete =
		options?.complete ??
		(registry && settings.summary ? summaryCompleter(registry, settings.summary) : undefined);
	if (!complete) return fallback();
	const timeoutMs = options?.timeoutMs ?? MEMORY_PROPOSAL_SUMMARY_TIMEOUT_MS;
	try {
		const raw = await runWithTimeout(
			complete(SYSTEM_PROMPT, buildUserPrompt(input), MEMORY_PROPOSAL_MAX_TOKENS),
			timeoutMs,
		);
		if (!raw) return fallback();
		return parseMemoryProposalSummary(raw) ?? fallback();
	} catch {
		return fallback();
	}
}
