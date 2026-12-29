import { isStatelessLargeWindowModel } from "./soft-cap.ts";

export const DEFAULT_BOUNDARY_MIN_TOOL_RESULT_CHARS = 16_384;
export const DEFAULT_BOUNDARY_KEEP_RECENT_TOOL_RESULTS = 2;
export const DEFAULT_BOUNDARY_HEAD_CHARS = 2_400;
export const DEFAULT_BOUNDARY_TAIL_CHARS = 1_200;

export interface BoundaryEvapOptions {
	/** Only trim stale toolResult blocks exceeding this char count (default 16_384). */
	minToolResultChars?: number;
	/** Preserve the N most recent toolResult messages untouched (default 2). */
	keepRecentToolResults?: number;
	/** Leading chars kept in each evaporated toolResult stub (default 2_400). */
	headChars?: number;
	/** Trailing chars kept in each evaporated toolResult stub (default 1_200). */
	tailChars?: number;
	/** Preserve error toolResults untouched (default true). */
	preserveErrors?: boolean;
}

export interface BoundaryEvapResult<TMessage> {
	readonly messages: TMessage[];
	readonly evictedCount: number;
	readonly evictedToolCallIds: readonly string[];
	readonly originalChars: number;
	readonly boundedChars: number;
	readonly savedEstTokens: number;
}

interface TextBlockLike {
	type: "text";
	text: string;
	[key: string]: unknown;
}

function isTextBlock(value: unknown): value is TextBlockLike {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as { type?: unknown }).type === "text" &&
		typeof (value as { text?: unknown }).text === "string"
	);
}

function positiveIntOr(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

const BOUNDARY_EVAP_MARKER = "compaction-boundary evaporated ";

function buildBoundaryStubText(
	text: string,
	toolName: string,
	toolCallId: string | undefined,
	headChars: number,
	tailChars: number,
): string | undefined {
	if (text.includes(BOUNDARY_EVAP_MARKER)) return undefined;
	const ref = toolCallId ? `read_tool_output(toolCallId="${toolCallId}")` : "read_tool_output";
	const maxNoticeLen =
		`\n\n… [${BOUNDARY_EVAP_MARKER}${text.length} chars from ${toolName} output; inspect full output via ${ref}] …\n\n`
			.length;
	const available = text.length - maxNoticeLen - 1;
	if (available <= 0) return undefined;
	const totalKeep = headChars + tailChars;
	const effHead =
		totalKeep > available ? Math.max(1, Math.floor((available * headChars) / totalKeep)) : headChars;
	const effTail = totalKeep > available ? Math.max(0, available - effHead) : tailChars;
	const head = text.slice(0, effHead).trimEnd();
	const tail = effTail > 0 ? text.slice(-effTail).trimStart() : "";
	const omitted = Math.max(0, text.length - head.length - tail.length);
	if (omitted <= 0) return undefined;
	const notice = `\n\n… [${BOUNDARY_EVAP_MARKER}${omitted} chars from ${toolName} output; inspect full output via ${ref}] …\n\n`;
	const stub = tail ? `${head}${notice}${tail}` : `${head}${notice}`;
	return stub.length < text.length ? stub : undefined;
}

function trimToolResultMessage<TMessage extends Record<string, unknown>>(
	message: TMessage,
	minChars: number,
	headChars: number,
	tailChars: number,
): { message: TMessage; changed: boolean; originalChars: number; boundedChars: number } {
	const toolName = typeof message.toolName === "string" && message.toolName ? message.toolName : "tool";
	const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
	const content = message.content;

	if (typeof content === "string") {
		if (content.length <= minChars) {
			return { message, changed: false, originalChars: content.length, boundedChars: content.length };
		}
		const stub = buildBoundaryStubText(content, toolName, toolCallId, headChars, tailChars);
		if (!stub) {
			return { message, changed: false, originalChars: content.length, boundedChars: content.length };
		}
		return {
			message: { ...message, content: stub },
			changed: true,
			originalChars: content.length,
			boundedChars: stub.length,
		};
	}

	if (!Array.isArray(content)) {
		return { message, changed: false, originalChars: 0, boundedChars: 0 };
	}

	let originalChars = 0;
	let boundedChars = 0;
	let changed = false;
	const nextBlocks = content.map((block) => {
		if (!isTextBlock(block)) return block;
		originalChars += block.text.length;
		if (block.text.length <= minChars) {
			boundedChars += block.text.length;
			return block;
		}
		const stub = buildBoundaryStubText(block.text, toolName, toolCallId, headChars, tailChars);
		if (!stub) {
			boundedChars += block.text.length;
			return block;
		}
		boundedChars += stub.length;
		changed = true;
		return { ...block, text: stub };
	});

	return {
		message: changed ? { ...message, content: nextBlocks } : message,
		changed,
		originalChars,
		boundedChars,
	};
}

/**
 * Light, immutable evaporation of oversized historical `toolResult` blocks intended
 * strictly for compaction / safe boundaries so healthy turns never jitter prompt prefix caches.
 * Returns the original array reference when no message qualifies for evaporation.
 */
export function evaporateBoundaryToolResults<TMessage extends { role?: string }>(
	messages: readonly TMessage[],
	options: BoundaryEvapOptions = {},
): BoundaryEvapResult<TMessage> {
	const minChars = Math.max(
		512,
		positiveIntOr(options.minToolResultChars, DEFAULT_BOUNDARY_MIN_TOOL_RESULT_CHARS),
	);
	const keepRecent = positiveIntOr(options.keepRecentToolResults, DEFAULT_BOUNDARY_KEEP_RECENT_TOOL_RESULTS);
	const headChars = Math.max(256, positiveIntOr(options.headChars, DEFAULT_BOUNDARY_HEAD_CHARS));
	const tailChars = positiveIntOr(options.tailChars, DEFAULT_BOUNDARY_TAIL_CHARS);
	const preserveErrors = options.preserveErrors !== false;

	const toolResultIndices: number[] = [];
	for (let i = 0; i < messages.length; i += 1) {
		if (messages[i]?.role === "toolResult") toolResultIndices.push(i);
	}
	if (toolResultIndices.length <= keepRecent) {
		return {
			messages: messages as TMessage[],
			evictedCount: 0,
			evictedToolCallIds: [],
			originalChars: 0,
			boundedChars: 0,
			savedEstTokens: 0,
		};
	}

	const protectedIndices = new Set(keepRecent > 0 ? toolResultIndices.slice(-keepRecent) : []);
	const nextMessages: TMessage[] = [...messages];
	const evictedToolCallIds: string[] = [];
	let evictedCount = 0;
	let originalChars = 0;
	let boundedChars = 0;

	for (const idx of toolResultIndices) {
		if (protectedIndices.has(idx)) continue;
		const msg = messages[idx] as (TMessage & Record<string, unknown>) | undefined;
		if (!msg) continue;
		if (preserveErrors && msg.isError === true) continue;
		if (msg.pinned === true) continue;

		const trimmed = trimToolResultMessage(msg, minChars, headChars, tailChars);
		if (!trimmed.changed) continue;
		nextMessages[idx] = trimmed.message;
		evictedCount += 1;
		originalChars += trimmed.originalChars;
		boundedChars += trimmed.boundedChars;
		if (typeof msg.toolCallId === "string" && msg.toolCallId.length > 0) {
			evictedToolCallIds.push(msg.toolCallId);
		}
	}

	if (evictedCount === 0) {
		return {
			messages: messages as TMessage[],
			evictedCount: 0,
			evictedToolCallIds: [],
			originalChars: 0,
			boundedChars: 0,
			savedEstTokens: 0,
		};
	}

	const savedChars = Math.max(0, originalChars - boundedChars);
	return {
		messages: nextMessages,
		evictedCount,
		evictedToolCallIds,
		originalChars,
		boundedChars,
		savedEstTokens: Math.ceil(savedChars / 4),
	};
}

/**
 * Applies light boundary-only evaporation to compaction preparation messages when
 * targeting a stateless large-window model (never touches normal non-boundary turns).
 */
export function evaporateCompactionPreparation<
	TPrep extends { messagesToSummarize: readonly { role?: string }[] },
>(
	preparation: TPrep,
	model: { provider?: string; id?: string; api?: string; contextWindow?: number } | undefined,
	enabled = true,
	options: BoundaryEvapOptions = {},
): { preparation: TPrep; evictedCount: number } {
	if (!enabled || !model) return { preparation, evictedCount: 0 };
	if (
		!isStatelessLargeWindowModel(model.contextWindow ?? 0, {
			provider: model.provider,
			modelId: model.id,
			api: model.api,
		})
	) {
		return { preparation, evictedCount: 0 };
	}
	const evap = evaporateBoundaryToolResults(preparation.messagesToSummarize, options);
	if (evap.evictedCount === 0) return { preparation, evictedCount: 0 };
	return {
		preparation: { ...preparation, messagesToSummarize: evap.messages },
		evictedCount: evap.evictedCount,
	};
}
