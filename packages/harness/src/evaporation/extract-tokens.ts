import { createHash } from "node:crypto";
import { estTokens } from "./estimate.ts";
import type { EvapClass, EvapConfig, EvapImageBlock, EvapTextBlock } from "./types.ts";

/** 「[输出已淘汰：…]」类标记行 token */
export const MARKER_TOKENS = 30;
/** external 类 stub 标记 token */
const EXTERNAL_MARKER_TOKENS = 40;
/** 用户贴的代码块折叠字节门槛 */
export const FOLD_BLOCK_MIN_BYTES = 512;
/** 用户代码块折叠保留头行数 */
export const FOLD_HEAD_LINES = 5;
/** read 类免裁门槛：字节 <= 12 KiB，或逻辑行数 <= 300 且字节 <= 128 KiB 一律完整保留 */
export const READ_EXEMPT_MAX_BYTES = 12 * 1024;
export const READ_EXEMPT_MAX_LINES = 300;
export const READ_EXEMPT_HARD_MAX_BYTES = 128 * 1024;
/** read 类 snip 头/尾行数 */
export const READ_HEAD = 40;
export const READ_TAIL = 15;
/** stub 保留尾部行数 */
export const STUB_TAIL = 5;

export function isReadEvapExempt(text: string, lines?: readonly string[]): boolean {
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes <= READ_EXEMPT_MAX_BYTES) return true;
	if (bytes > READ_EXEMPT_HARD_MAX_BYTES) return false;
	const rawCount = lines ? lines.length : text.split("\n").length;
	const lineCount = text.endsWith("\n") && rawCount > 1 ? rawCount - 1 : rawCount;
	return lineCount <= READ_EXEMPT_MAX_LINES;
}

export function sha12(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function headTailTokens(lines: string[], head: number, tail: number): number {
	if (lines.length <= head + tail + 2) return -1;
	return (
		estTokens(lines.slice(0, head).join("\n")) + estTokens(lines.slice(-tail).join("\n")) + MARKER_TOKENS
	);
}

export function foldUserTokens(text: string): number {
	const parts = text.split("```");
	if (parts.length < 3) return -1;
	let hasBigBlock = false;
	let total = 0;
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i] ?? "";
		if (i % 2 === 0) {
			total += estTokens(part);
			continue;
		}
		const lines = part.split("\n");
		if (part.length >= FOLD_BLOCK_MIN_BYTES && lines.length > 7) {
			hasBigBlock = true;
			total += estTokens(lines.slice(0, FOLD_HEAD_LINES).join("\n")) + MARKER_TOKENS;
		} else {
			total += estTokens(part);
		}
	}
	return hasBigBlock ? total : -1;
}

export function trimAssistantTokens(text: string): number {
	const sents = text.split(/(?<=[。！？.!?\n])/);
	return estTokens(sents.slice(0, 2).join("")) + MARKER_TOKENS;
}

export function classifyTool(toolName: string | undefined, protectedTools: string[]): EvapClass {
	switch (toolName) {
		case "read":
			return "read";
		case "webfetch":
		case "bio_db":
		case "mcp":
		case "mcpScript":
		case "search_pi_packages":
			return "external";
		case "edit":
		case "write":
			return "editWrite";
		default:
			if (toolName && protectedTools.includes(toolName)) return "protected";
			return "command";
	}
}

export function isToolResultCls(cls: EvapClass): boolean {
	return cls === "read" || cls === "command" || cls === "external" || cls === "editWrite";
}

export function isEvapTextBlock(b: unknown): b is EvapTextBlock {
	return (
		typeof b === "object" &&
		b !== null &&
		(b as { type?: unknown }).type === "text" &&
		typeof (b as { text?: unknown }).text === "string"
	);
}

export function isEvapImageBlock(b: unknown): b is EvapImageBlock {
	return (
		typeof b === "object" &&
		b !== null &&
		(b as { type?: unknown }).type === "image" &&
		typeof (b as { data?: unknown }).data === "string"
	);
}

export function toolResultTokens(
	cls: EvapClass,
	text: string,
	config: EvapConfig,
): { tFull: number; tSnip: number; tStub: number } {
	const lines = text.split("\n");
	const tFull = estTokens(text);
	let tSnip = tFull;
	let tStub = tFull;
	if (cls === "read") {
		if (!isReadEvapExempt(text, lines)) {
			const ht = headTailTokens(lines, READ_HEAD, READ_TAIL);
			tSnip = ht < 0 ? tFull : ht;
			tStub = MARKER_TOKENS;
		}
	} else if (cls === "command" || cls === "external") {
		if (text.length > config.headTailThreshold) {
			const ht = headTailTokens(lines, config.headLines, config.tailLines);
			tSnip = ht < 0 ? tFull : ht;
		}
		tStub =
			cls === "external"
				? estTokens(lines[0] ?? "") + EXTERNAL_MARKER_TOKENS
				: (lines.length > STUB_TAIL + 2 ? estTokens(lines.slice(-STUB_TAIL).join("\n")) : tFull) +
					MARKER_TOKENS;
	} else if (cls === "editWrite" && text.length > config.headTailThreshold) {
		tStub = estTokens(lines.slice(-STUB_TAIL).join("\n")) + MARKER_TOKENS;
	}
	return { tFull, tSnip, tStub };
}
