import { estimateTokens, type SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import {
	type CompactionSoftCapOptions,
	DEFAULT_EMERGENCY_RATIO,
	DEFAULT_WARN_RATIO,
	resolveCompactionSoftCap,
} from "./soft-cap.ts";

export {
	COMPACTION_MAX_TRIGGER_ENV,
	DEFAULT_LARGE_WINDOW_THRESHOLD,
	DEFAULT_MAX_TRIGGER_TOKENS,
	MIN_SOFT_CAP_TRIGGER_TOKENS,
	resolveCompactionSoftCap,
} from "./soft-cap.ts";

export type CompactionPreparation = SessionBeforeCompactEvent["preparation"];
export type CompactionMessage = CompactionPreparation["messagesToSummarize"][number];

export const DEFAULT_TRIGGER_RATIO = 0.8;
export const DEFAULT_RESERVE_RATIO = 0.2;
export const DEFAULT_MIN_RESERVE_TOKENS = 8_192;
export const DEFAULT_MAX_RESERVE_TOKENS = 65_536;
export const DEFAULT_MAX_ITEM_CHARS = 12_000;
export const DEFAULT_MAX_TOTAL_CHARS = 120_000;
export const DEFAULT_MIN_SUMMARY_TOKENS = 2_048;

export interface CompactionBudgetOptions extends CompactionSoftCapOptions {
	triggerRatio?: number;
	reserveRatio?: number;
	minReserveTokens?: number;
	maxReserveTokens?: number;
}

export interface CompactionBudget {
	valid: boolean;
	contextWindow: number;
	effectiveBudgetTokens: number;
	reserveTokens: number;
	triggerTokens: number;
	warnTokens: number;
	emergencyTokens: number;
	triggerRatio: number;
	reserveRatio: number;
	softCapApplied: boolean;
}

export interface BoundCompactionOptions {
	maxItemChars?: number;
	maxTotalChars?: number;
}

export interface BoundCompactionStats {
	truncatedItems: number;
	droppedItems: number;
	originalChars: number;
	boundedChars: number;
}

export interface BoundCompactionResult extends BoundCompactionStats {
	messages: CompactionMessage[];
}

function clampRatio(value: number | undefined, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value >= 1) {
		return fallback;
	}
	return value;
}

function clampPositiveInt(value: number | undefined, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return fallback;
	}
	return Math.floor(value);
}

/**
 * Compute dynamic compaction trigger and reserve thresholds as a percentage of
 * the active model's context window, clamped to safe bounds for 32K–1M models.
 */
export function computePercentageCompactionBudget(
	contextWindow: number,
	options: CompactionBudgetOptions = {},
): CompactionBudget {
	const hasExplicitTrigger = options.triggerRatio !== undefined;
	const hasExplicitReserve = options.reserveRatio !== undefined;
	const triggerRatio = clampRatio(
		options.triggerRatio,
		hasExplicitReserve ? 1 - clampRatio(options.reserveRatio, DEFAULT_RESERVE_RATIO) : DEFAULT_TRIGGER_RATIO,
	);
	const reserveRatio = clampRatio(
		options.reserveRatio,
		hasExplicitTrigger ? 1 - triggerRatio : DEFAULT_RESERVE_RATIO,
	);

	if (!Number.isFinite(contextWindow) || Math.floor(contextWindow) < 4) {
		return {
			valid: false,
			contextWindow: 0,
			effectiveBudgetTokens: 0,
			reserveTokens: 0,
			triggerTokens: Number.POSITIVE_INFINITY,
			warnTokens: Number.POSITIVE_INFINITY,
			emergencyTokens: Number.POSITIVE_INFINITY,
			triggerRatio,
			reserveRatio,
			softCapApplied: false,
		};
	}

	const normalizedWindow = Math.floor(contextWindow);
	const minReserve = clampPositiveInt(options.minReserveTokens, DEFAULT_MIN_RESERVE_TOKENS);
	const maxReserve = Math.max(
		minReserve,
		clampPositiveInt(options.maxReserveTokens, DEFAULT_MAX_RESERVE_TOKENS),
	);
	const rawReserve = Math.round(normalizedWindow * reserveRatio);
	const clampedReserve =
		normalizedWindow <= minReserve
			? Math.min(rawReserve, Math.max(2, Math.floor(normalizedWindow * 0.5)))
			: Math.min(maxReserve, Math.max(minReserve, rawReserve));
	const baseReserve = Math.min(Math.max(2, clampedReserve), normalizedWindow - 2);
	const rawTrigger = Math.min(normalizedWindow - 2, Math.max(2, normalizedWindow - baseReserve));
	const softCap = resolveCompactionSoftCap(normalizedWindow, rawTrigger, minReserve, options);
	const triggerTokens = Math.min(normalizedWindow - 2, Math.max(2, softCap.triggerTokens));
	const reserveTokens = Math.max(1, normalizedWindow - triggerTokens);
	const effectiveBudgetTokens = softCap.applied ? triggerTokens : normalizedWindow;
	const warnTokens = Math.max(1, Math.min(triggerTokens - 1, Math.round(triggerTokens * DEFAULT_WARN_RATIO)));
	const emergencyFloor = Math.min(normalizedWindow - 1, triggerTokens + 1);
	const emergencyRaw = softCap.applied
		? Math.round(triggerTokens * DEFAULT_EMERGENCY_RATIO)
		: Math.round(triggerTokens + baseReserve * 0.5);
	const emergencyTokens = Math.min(normalizedWindow - 1, Math.max(emergencyFloor, emergencyRaw));

	return {
		valid: true,
		contextWindow: normalizedWindow,
		effectiveBudgetTokens,
		reserveTokens,
		triggerTokens,
		warnTokens,
		emergencyTokens,
		triggerRatio: triggerTokens / normalizedWindow,
		reserveRatio: reserveTokens / normalizedWindow,
		softCapApplied: softCap.applied,
	};
}

/** Bound a single text block by keeping leading and trailing lines within `maxChars`. */
export function boundCompactionText(text: string, maxChars: number): { text: string; truncated: boolean } {
	const limit = Math.max(64, Math.floor(maxChars));
	if (text.length <= limit) return { text, truncated: false };
	const markerTemplate = (cut: number) => `\n… [truncated ${cut} chars for bounded compaction summary] …\n`;
	const estimatedMarker = markerTemplate(text.length);
	const available = Math.max(16, limit - estimatedMarker.length);
	const headBudget = Math.floor(available * 0.6);
	const tailBudget = Math.max(8, available - headBudget);
	const head = sliceAtLineBoundary(text, headBudget, "head");
	const tail = sliceAtLineBoundary(text, tailBudget, "tail");
	const cut = Math.max(0, text.length - head.length - tail.length);
	const marker = markerTemplate(cut);
	const combined = `${head}${marker}${tail}`;
	if (combined.length <= limit) return { text: combined, truncated: true };
	return { text: combined.slice(0, limit), truncated: true };
}

function sliceAtLineBoundary(text: string, budget: number, side: "head" | "tail"): string {
	if (budget <= 0) return "";
	if (side === "head") {
		const raw = text.slice(0, budget);
		const lastNl = raw.lastIndexOf("\n");
		return lastNl >= Math.floor(budget * 0.5) ? raw.slice(0, lastNl) : raw;
	}
	const raw = text.slice(text.length - budget);
	const firstNl = raw.indexOf("\n");
	return firstNl >= 0 && firstNl <= Math.floor(budget * 0.5) ? raw.slice(firstNl + 1) : raw;
}

interface TextBlockLike {
	type: "text";
	text: string;
	[key: string]: unknown;
}

function isTextBlockLike(block: unknown): block is TextBlockLike {
	return (
		typeof block === "object" &&
		block !== null &&
		(block as { type?: unknown }).type === "text" &&
		typeof (block as { text?: unknown }).text === "string"
	);
}

function boundMessageContent(
	message: CompactionMessage,
	itemBudget: number,
): { message: CompactionMessage; originalChars: number; boundedChars: number; truncated: boolean } {
	const record = message as Record<string, unknown>;
	if (typeof record.content === "string") {
		const original = record.content;
		const bounded = boundCompactionText(original, itemBudget);
		return {
			message: bounded.truncated ? ({ ...record, content: bounded.text } as CompactionMessage) : message,
			originalChars: original.length,
			boundedChars: bounded.text.length,
			truncated: bounded.truncated,
		};
	}
	if (Array.isArray(record.content)) {
		return boundBlockArray(message, record, record.content, itemBudget);
	}
	if (typeof record.output === "string") {
		const original = record.output;
		const bounded = boundCompactionText(original, itemBudget);
		return {
			message: bounded.truncated ? ({ ...record, output: bounded.text } as CompactionMessage) : message,
			originalChars: original.length,
			boundedChars: bounded.text.length,
			truncated: bounded.truncated,
		};
	}
	if (typeof record.summary === "string") {
		const original = record.summary;
		const bounded = boundCompactionText(original, itemBudget);
		return {
			message: bounded.truncated ? ({ ...record, summary: bounded.text } as CompactionMessage) : message,
			originalChars: original.length,
			boundedChars: bounded.text.length,
			truncated: bounded.truncated,
		};
	}
	return { message, originalChars: 0, boundedChars: 0, truncated: false };
}

function boundBlockArray(
	message: CompactionMessage,
	record: Record<string, unknown>,
	blocks: unknown[],
	itemBudget: number,
): { message: CompactionMessage; originalChars: number; boundedChars: number; truncated: boolean } {
	let originalChars = 0;
	let boundedChars = 0;
	let truncated = false;
	let remaining = Math.max(64, Math.floor(itemBudget));
	const nextBlocks: unknown[] = [];
	for (const block of blocks) {
		if (!isTextBlockLike(block)) {
			nextBlocks.push(block);
			continue;
		}
		originalChars += block.text.length;
		if (remaining < 64) {
			truncated = true;
			continue;
		}
		const bounded = boundCompactionText(block.text, remaining);
		boundedChars += bounded.text.length;
		remaining = Math.max(0, remaining - bounded.text.length);
		if (!bounded.truncated) {
			nextBlocks.push(block);
			continue;
		}
		truncated = true;
		nextBlocks.push({ ...block, text: bounded.text });
	}
	return {
		message: truncated ? ({ ...record, content: nextBlocks } as CompactionMessage) : message,
		originalChars,
		boundedChars,
		truncated,
	};
}

/**
 * Bound messages passed into compaction summarization so oversized logs or stack
 * traces cannot stall or overflow the summarizer model.
 */
export function boundCompactionMessages(
	messages: readonly CompactionMessage[],
	options: BoundCompactionOptions = {},
): BoundCompactionResult {
	const maxItemChars = clampPositiveInt(options.maxItemChars, DEFAULT_MAX_ITEM_CHARS);
	const maxTotalChars = Math.max(
		maxItemChars,
		clampPositiveInt(options.maxTotalChars, DEFAULT_MAX_TOTAL_CHARS),
	);
	const itemBounded = messages.map((msg) => boundMessageContent(msg, maxItemChars));

	let originalChars = 0;
	for (const entry of itemBounded) originalChars += entry.originalChars;

	const keptReversed: CompactionMessage[] = [];
	let remainingTotal = maxTotalChars;
	let boundedChars = 0;
	let truncatedItems = 0;
	let droppedItems = 0;

	for (let i = itemBounded.length - 1; i >= 0; i--) {
		const entry = itemBounded[i];
		if (!entry) continue;
		if (entry.boundedChars <= remainingTotal) {
			keptReversed.push(entry.message);
			boundedChars += entry.boundedChars;
			remainingTotal -= entry.boundedChars;
			if (entry.truncated) truncatedItems += 1;
			continue;
		}
		if (remainingTotal >= 256) {
			const tightened = boundMessageContent(entry.message, remainingTotal);
			keptReversed.push(tightened.message);
			boundedChars += tightened.boundedChars;
			remainingTotal = Math.max(0, remainingTotal - tightened.boundedChars);
			truncatedItems += 1;
			continue;
		}
		droppedItems += 1;
	}

	keptReversed.reverse();
	return {
		messages: keptReversed,
		truncatedItems,
		droppedItems,
		originalChars,
		boundedChars,
	};
}

/** Build compaction instructions noting when oversized inputs were bounded. */
export function buildBoundedCompactionInstructions(
	baseInstructions: string | undefined,
	stats: BoundCompactionStats,
): string | undefined {
	if (stats.truncatedItems === 0 && stats.droppedItems === 0) {
		return baseInstructions;
	}
	const note =
		`[Compaction input bounded: ${stats.truncatedItems} truncated, ${stats.droppedItems} omitted ` +
		`(${stats.originalChars} -> ${stats.boundedChars} chars). Preserve key file paths, errors, and toolCallIds; ` +
		"full historical tool outputs remain inspectable via read_tool_output.]";
	const trimmed = baseInstructions?.trim();
	return trimmed ? `${trimmed}\n\n${note}` : note;
}

/** Bound both history and turn-prefix messages in a compaction preparation. */
export function boundCompactionPreparation(
	preparation: CompactionPreparation,
	maxItemChars: number,
	maxTotalChars: number,
): { preparation: CompactionPreparation; stats: BoundCompactionStats } {
	const history = boundCompactionMessages(preparation.messagesToSummarize, { maxItemChars, maxTotalChars });
	const remainingForPrefix = Math.max(maxItemChars, maxTotalChars - history.boundedChars);
	const prefix = boundCompactionMessages(preparation.turnPrefixMessages, {
		maxItemChars,
		maxTotalChars: remainingForPrefix,
	});
	return {
		preparation: {
			...preparation,
			messagesToSummarize: history.messages,
			turnPrefixMessages: prefix.messages,
		},
		stats: {
			truncatedItems: history.truncatedItems + prefix.truncatedItems,
			droppedItems: history.droppedItems + prefix.droppedItems,
			originalChars: history.originalChars + prefix.originalChars,
			boundedChars: history.boundedChars + prefix.boundedChars,
		},
	};
}

/** Estimate total input tokens scheduled for summarization in a preparation. */
export function estimatePreparationInputTokens(
	preparation: Pick<CompactionPreparation, "messagesToSummarize" | "turnPrefixMessages">,
): number {
	let tokens = 0;
	for (const msg of preparation.messagesToSummarize) {
		tokens += estimateTokens(msg);
	}
	for (const msg of preparation.turnPrefixMessages) {
		tokens += estimateTokens(msg);
	}
	return tokens;
}
