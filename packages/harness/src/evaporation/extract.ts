import { createHash } from "node:crypto";
import { estTokens, IMAGE_FULL_TOKENS, IMAGE_STUB_TOKENS } from "./estimate.ts";
import type {
	EvapClass,
	EvapConfig,
	EvapImageBlock,
	EvapPartInfo,
	EvapTextBlock,
	EvapWireMessage,
} from "./types.ts";

/** 「[输出已淘汰：…]」类标记行 token */
export const MARKER_TOKENS = 30;
/** external 类 stub 标记 token */
export const EXTERNAL_MARKER_TOKENS = 40;
/** 用户贴的代码块折叠字节门槛 */
export const FOLD_BLOCK_MIN_BYTES = 512;
/** 用户代码块折叠保留头行数 */
export const FOLD_HEAD_LINES = 5;
/** read 类 snip 头/尾行数 */
export const READ_HEAD = 10;
export const READ_TAIL = 5;
/** stub 保留尾部行数 */
export const STUB_TAIL = 5;

function sha12(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function userTextKey(text: string): string {
	return `h:${sha12(text)}`;
}

function userImageKey(data: string): string {
	return `h:img:${data.length}:${data.slice(0, 64)}`;
}

function assistantTextKey(text: string): string {
	return `ha:${sha12(text)}`;
}

function headTailTokens(lines: string[], head: number, tail: number): number {
	if (lines.length <= head + tail + 2) return -1;
	return (
		estTokens(lines.slice(0, head).join("\n")) + estTokens(lines.slice(-tail).join("\n")) + MARKER_TOKENS
	);
}

function foldUserTokens(text: string): number {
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

function trimAssistantTokens(text: string): number {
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

function extractUserParts(msg: EvapWireMessage, messageIndex: number): EvapPartInfo[] {
	const content = msg.content;
	const out: EvapPartInfo[] = [];
	if (typeof content === "string") {
		const tFull = estTokens(content);
		const fold = foldUserTokens(content);
		out.push({
			cls: "userText",
			kind: "userString",
			key: userTextKey(content),
			messageIndex,
			blockIndex: -1,
			text: content,
			tFull,
			tSnip: tFull,
			tStub: tFull,
			tFold: fold < 0 ? tFull : fold,
			tTrim: tFull,
			stubbable: false,
			bytes: content.length,
		});
		return out;
	}
	if (!Array.isArray(content)) return out;
	for (let i = 0; i < content.length; i++) {
		const b = content[i];
		if (isEvapTextBlock(b)) {
			const text = b.text;
			const tFull = estTokens(text);
			const fold = foldUserTokens(text);
			out.push({
				cls: "userText",
				kind: "userText",
				key: userTextKey(text),
				messageIndex,
				blockIndex: i,
				text,
				tFull,
				tSnip: tFull,
				tStub: tFull,
				tFold: fold < 0 ? tFull : fold,
				tTrim: tFull,
				stubbable: false,
				bytes: text.length,
			});
		} else if (isEvapImageBlock(b)) {
			out.push({
				cls: "image",
				kind: "userImage",
				key: userImageKey(b.data),
				messageIndex,
				blockIndex: i,
				tFull: IMAGE_FULL_TOKENS,
				tSnip: IMAGE_FULL_TOKENS,
				tStub: IMAGE_STUB_TOKENS,
				tFold: IMAGE_FULL_TOKENS,
				tTrim: IMAGE_FULL_TOKENS,
				stubbable: true,
				bytes: 0,
			});
		}
	}
	return out;
}

function extractAssistantParts(msg: EvapWireMessage, messageIndex: number): EvapPartInfo[] {
	const content = msg.content;
	const out: EvapPartInfo[] = [];
	if (!Array.isArray(content)) return out;
	for (let i = 0; i < content.length; i++) {
		const b = content[i];
		if (typeof b !== "object" || b === null) continue;
		const t = (b as { type?: unknown }).type;
		if (t === "thinking") continue;
		if (t === "text" && typeof (b as { text?: unknown }).text === "string") {
			const text = (b as EvapTextBlock).text;
			const tFull = estTokens(text);
			out.push({
				cls: "assistantText",
				kind: "assistantText",
				key: assistantTextKey(text),
				messageIndex,
				blockIndex: i,
				text,
				tFull,
				tSnip: tFull,
				tStub: tFull,
				tFold: tFull,
				tTrim: text.length > 400 ? trimAssistantTokens(text) : tFull,
				stubbable: false,
				bytes: text.length,
			});
		} else if (t === "toolCall") {
			const call = b as { id?: unknown; name?: unknown; arguments?: unknown };
			const argsJson = JSON.stringify(call.arguments ?? {});
			const tFull = estTokens(argsJson) + MARKER_TOKENS;
			out.push({
				cls: "toolCall",
				kind: "toolCall",
				key: `call:${typeof call.id === "string" ? call.id : sha12(argsJson)}`,
				messageIndex,
				blockIndex: i,
				toolName: typeof call.name === "string" ? call.name : undefined,
				tFull,
				tSnip: 0,
				tStub: 0,
				tFold: 0,
				tTrim: 0,
				stubbable: false,
				bytes: argsJson.length,
			});
		}
	}
	return out;
}

function toolResultTokens(
	cls: ReturnType<typeof classifyTool>,
	text: string,
	config: EvapConfig,
): { tFull: number; tSnip: number; tStub: number } {
	const lines = text.split("\n");
	const tFull = estTokens(text);
	let tSnip = tFull;
	let tStub = tFull;
	if (cls === "read") {
		const ht = headTailTokens(lines, READ_HEAD, READ_TAIL);
		tSnip = ht < 0 ? tFull : ht;
		tStub = MARKER_TOKENS;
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

function extractToolResultParts(
	msg: EvapWireMessage,
	messageIndex: number,
	config: EvapConfig,
): EvapPartInfo[] {
	const tr = msg as {
		toolCallId?: unknown;
		toolName?: unknown;
		content?: unknown;
		isError?: unknown;
		details?: unknown;
	};
	const toolName = typeof tr.toolName === "string" ? tr.toolName : undefined;
	const toolCallId = typeof tr.toolCallId === "string" ? tr.toolCallId : "";
	const blocks = Array.isArray(tr.content) ? tr.content : [];
	const pinned =
		typeof tr.details === "object" &&
		tr.details !== null &&
		(tr.details as { compactionProtected?: unknown }).compactionProtected === true;
	const textBlocks: Array<{ index: number; text: string }> = [];
	for (let i = 0; i < blocks.length; i++) {
		const b = blocks[i];
		if (isEvapTextBlock(b)) textBlocks.push({ index: i, text: b.text });
	}
	const text = textBlocks.map((tb) => tb.text).join("\n");
	const cls = pinned ? "protected" : classifyTool(toolName, config.protectedTools);
	const { tFull, tSnip, tStub } = toolResultTokens(cls, text, config);
	const out: EvapPartInfo[] = [
		{
			cls,
			kind: "trText",
			key: toolCallId ? `tr:${toolCallId}` : `tr:noid:${sha12(text)}`,
			messageIndex,
			blockIndex: textBlocks.length > 0 ? (textBlocks[0]?.index ?? -1) : -1,
			toolCallId,
			toolName,
			isError: tr.isError === true,
			pinned,
			text,
			tFull,
			tSnip,
			tStub,
			tFold: tFull,
			tTrim: tFull,
			stubbable: cls !== "protected",
			bytes: text.length,
		},
	];
	let imageIdx = 0;
	for (let i = 0; i < blocks.length; i++) {
		if (!isEvapImageBlock(blocks[i])) continue;
		out.push({
			cls: "image",
			kind: "trImage",
			key: `tr:${toolCallId}:img${imageIdx++}`,
			messageIndex,
			blockIndex: i,
			toolCallId,
			toolName,
			tFull: IMAGE_FULL_TOKENS,
			tSnip: IMAGE_FULL_TOKENS,
			tStub: IMAGE_STUB_TOKENS,
			tFold: IMAGE_FULL_TOKENS,
			tTrim: IMAGE_FULL_TOKENS,
			stubbable: true,
			bytes: 0,
		});
	}
	return out;
}

/** 全 wire → part 静态信息列表（纯函数） */
export function extractParts(messages: EvapWireMessage[], config: EvapConfig): EvapPartInfo[] {
	const out: EvapPartInfo[] = [];
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (!msg) continue;
		const role = (msg as { role?: unknown }).role;
		const extracted =
			role === "user"
				? extractUserParts(msg, i)
				: role === "assistant"
					? extractAssistantParts(msg, i)
					: role === "toolResult"
						? extractToolResultParts(msg, i, config)
						: [];
		for (const p of extracted) out.push(p);
	}
	return out;
}
