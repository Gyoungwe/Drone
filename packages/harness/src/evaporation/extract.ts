import { estTokens, IMAGE_FULL_TOKENS, IMAGE_STUB_TOKENS } from "./estimate.ts";
import {
	classifyTool,
	FOLD_BLOCK_MIN_BYTES,
	FOLD_HEAD_LINES,
	foldUserTokens,
	isEvapImageBlock,
	isEvapTextBlock,
	isToolResultCls,
	MARKER_TOKENS,
	READ_HEAD,
	READ_TAIL,
	STUB_TAIL,
	sha12,
	toolResultTokens,
	trimAssistantTokens,
} from "./extract-tokens.ts";
import type { EvapConfig, EvapPartInfo, EvapTextBlock, EvapWireMessage } from "./types.ts";

export {
	FOLD_BLOCK_MIN_BYTES,
	FOLD_HEAD_LINES,
	isEvapTextBlock,
	isToolResultCls,
	READ_HEAD,
	READ_TAIL,
	STUB_TAIL,
};

function userTextKey(text: string): string {
	return `h:${sha12(text)}`;
}

function userImageKey(data: string): string {
	return `h:img:${data.length}:${data.slice(0, 64)}`;
}

function assistantTextKey(text: string): string {
	return `ha:${sha12(text)}`;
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

function isCodemodePartialFailure(details: unknown): boolean {
	return (
		typeof details === "object" &&
		details !== null &&
		(details as { codemodeSummary?: { partialFailure?: unknown } }).codemodeSummary?.partialFailure === true
	);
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
			isError: tr.isError === true || isCodemodePartialFailure(tr.details),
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
