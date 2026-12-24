import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const MIN_MCP_IMAGE_FRAMES = 2;
export const MAX_MCP_IMAGE_FRAMES = 3;
export const DEFAULT_MAX_MCP_IMAGE_FRAMES = MAX_MCP_IMAGE_FRAMES;

export interface McpVisionEvaporationOptions {
	/** Number of most recent MCP image frames to keep intact in context (clamped to 2..3, default 3). */
	readonly maxFrames?: number;
}

export interface McpContentBlockLike {
	readonly type?: unknown;
	readonly text?: unknown;
	readonly data?: unknown;
	readonly mimeType?: unknown;
}

export interface McpMessageLike {
	readonly role?: unknown;
	readonly toolName?: unknown;
	readonly content?: unknown;
	readonly timestamp?: unknown;
}

export interface McpVisionEvaporationResult<T extends McpMessageLike> {
	readonly messages: T[];
	readonly modified: boolean;
	readonly totalFrames: number;
	readonly keptFrames: number;
	readonly evaporatedFrames: number;
	readonly savedBytes: number;
}

interface FrameLocation {
	readonly msgIndex: number;
	readonly blockIndex: number;
	readonly toolName: string;
	readonly bytes: number;
	readonly summary?: string;
	readonly timestamp?: number;
}

function clampMaxFrames(raw: number | undefined): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_MAX_MCP_IMAGE_FRAMES;
	const rounded = Math.floor(raw);
	return Math.max(MIN_MCP_IMAGE_FRAMES, Math.min(MAX_MCP_IMAGE_FRAMES, rounded));
}

function isMcpToolResultMessage(msg: unknown): msg is McpMessageLike & {
	role: "toolResult";
	toolName: string;
	content: readonly unknown[];
} {
	if (!msg || typeof msg !== "object") return false;
	const rec = msg as McpMessageLike;
	return (
		rec.role === "toolResult" &&
		typeof rec.toolName === "string" &&
		rec.toolName.trim().toLowerCase().startsWith("mcp__") &&
		Array.isArray(rec.content)
	);
}

function isImageBlock(block: unknown): block is McpContentBlockLike {
	return Boolean(block && typeof block === "object" && (block as McpContentBlockLike).type === "image");
}

function estimateImageBytes(block: McpContentBlockLike): number {
	if (typeof block.data !== "string" || block.data.length === 0) return 0;
	try {
		return Buffer.byteLength(block.data, "base64");
	} catch {
		return block.data.length;
	}
}

function formatSavedBytes(bytes: number): string {
	if (bytes <= 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function extractSiblingSummary(content: readonly unknown[]): string | undefined {
	for (const item of content) {
		if (!item || typeof item !== "object") continue;
		const block = item as McpContentBlockLike;
		if (block.type !== "text" || typeof block.text !== "string") continue;
		const raw = block.text.trimStart().slice(0, 2048).trim();
		if (!raw) continue;
		const titleMatch = raw.match(/(?:window|title|app)\s*[:=]\s*["']?([^"'\r\n,]{1,80})/iu);
		const nl = raw.search(/\r?\n/u);
		const firstLine = nl >= 0 ? raw.slice(0, nl) : raw;
		const candidate = (titleMatch?.[1] ?? firstLine).replaceAll(/\s+/gu, " ").trim();
		if (candidate) {
			return candidate.length > 80 ? `${candidate.slice(0, 79)}…` : candidate;
		}
	}
	return undefined;
}

function formatEvaporatedPlaceholder(
	loc: FrameLocation,
	frameIndex: number,
	maxFrames: number,
): { type: "text"; text: string } {
	const parts = [
		"MCP 历史截图已蒸发以节省上下文",
		`tool=${loc.toolName}`,
		`frame=#${frameIndex}`,
		...(loc.timestamp !== undefined ? [`ts=${new Date(loc.timestamp).toISOString()}`] : []),
		...(loc.summary ? [`summary=${loc.summary}`] : []),
		`saved=${formatSavedBytes(loc.bytes)}`,
		`保留最近 ${maxFrames} 帧`,
	];
	return { type: "text", text: `[${parts.join(" · ")}]` };
}

/**
 * Rolling evaporation for `mcp__*` toolResult image blocks:
 * keeps only the most recent `maxFrames` (2..3, default 3) image blocks intact and replaces older
 * MCP screenshots with compact text placeholders without touching non-MCP images.
 */
export function evaporateMcpImages<T extends McpMessageLike>(
	messages: readonly T[],
	options?: McpVisionEvaporationOptions,
): McpVisionEvaporationResult<T> {
	const maxFrames = clampMaxFrames(options?.maxFrames);
	const frames: FrameLocation[] = [];

	for (let msgIndex = 0; msgIndex < messages.length; msgIndex += 1) {
		const msg = messages[msgIndex];
		if (!isMcpToolResultMessage(msg)) continue;
		const summary = extractSiblingSummary(msg.content);
		const timestamp =
			typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) ? msg.timestamp : undefined;
		for (let blockIndex = 0; blockIndex < msg.content.length; blockIndex += 1) {
			const block = msg.content[blockIndex];
			if (!isImageBlock(block)) continue;
			frames.push({
				msgIndex,
				blockIndex,
				toolName: msg.toolName.trim(),
				bytes: estimateImageBytes(block),
				summary,
				timestamp,
			});
		}
	}

	const totalFrames = frames.length;
	if (totalFrames <= maxFrames) {
		return {
			messages: messages as T[],
			modified: false,
			totalFrames,
			keptFrames: totalFrames,
			evaporatedFrames: 0,
			savedBytes: 0,
		};
	}

	const evictCount = totalFrames - maxFrames;
	const replacementsByMsg = new Map<number, Map<number, { type: "text"; text: string }>>();
	let savedBytes = 0;

	for (let i = 0; i < evictCount; i += 1) {
		const loc = frames[i];
		if (!loc) continue;
		savedBytes += loc.bytes;
		let byBlock = replacementsByMsg.get(loc.msgIndex);
		if (!byBlock) {
			byBlock = new Map();
			replacementsByMsg.set(loc.msgIndex, byBlock);
		}
		byBlock.set(loc.blockIndex, formatEvaporatedPlaceholder(loc, i + 1, maxFrames));
	}

	const nextMessages = messages.map((msg, msgIndex) => {
		const byBlock = replacementsByMsg.get(msgIndex);
		if (!byBlock || !isMcpToolResultMessage(msg)) return msg;
		const nextContent = msg.content.map((block, blockIndex) => byBlock.get(blockIndex) ?? block);
		return { ...msg, content: nextContent } as T;
	});

	return {
		messages: nextMessages,
		modified: true,
		totalFrames,
		keptFrames: maxFrames,
		evaporatedFrames: evictCount,
		savedBytes,
	};
}

/** Registers the rolling `mcp__*` screenshot evaporation hook on the `context` pipeline. */
export function registerMcpVisionEvaporation(pi: ExtensionAPI, options?: McpVisionEvaporationOptions): void {
	pi.on("context", (event) => {
		const result = evaporateMcpImages(event.messages as readonly McpMessageLike[], options);
		if (!result.modified) return undefined;
		return { messages: result.messages as unknown as typeof event.messages };
	});
}
