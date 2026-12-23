import {
	FOLD_BLOCK_MIN_BYTES,
	FOLD_HEAD_LINES,
	isEvapTextBlock,
	READ_HEAD,
	READ_TAIL,
	STUB_TAIL,
} from "./extract.ts";
import type {
	EvapConfig,
	EvapDecisionMap,
	EvapLevel,
	EvapPartInfo,
	EvapTextBlock,
	EvapWireMessage,
} from "./types.ts";

/** 图片占位文本 */
export const IMAGE_STUB_TEXT = "[图片已淘汰，可用原方式重新获取]";

function kb(bytes: number): string {
	return `${(bytes / 1024).toFixed(1)}KB`;
}

function firstLineOf(text: string): string {
	return text.split("\n")[0] ?? "";
}

function replaceTextBlock(b: EvapTextBlock, text: string): EvapTextBlock {
	const copy = { ...b, text };
	delete copy.textSignature;
	return copy;
}

function renderReadSnip(text: string): string {
	const lines = text.split("\n");
	const head = lines.slice(0, READ_HEAD);
	const tail = lines.slice(-READ_TAIL);
	const cut = lines.length - head.length - tail.length;
	const nextOffset = head.length + 1;
	const suggestedLimit = Math.min(cut, 200);
	return `${head.join("\n")}\n…（已截断 ${cut} 行，共 ${lines.length} 行；可用 read(offset=${nextOffset}, limit=${suggestedLimit}) 分页重读中间内容）\n${tail.join("\n")}`;
}

function renderCmdSnip(text: string, config: EvapConfig, external: boolean): string {
	const lines = text.split("\n");
	const head = lines.slice(0, config.headLines);
	const tail = lines.slice(-config.tailLines);
	const cut = lines.length - head.length - tail.length;
	const hint = external
		? "需要时查看保存的回执或只读查询结果；不要重放写入操作"
		: "请查看保存的日志或执行回执；不要为恢复输出重跑命令";
	return `${head.join("\n")}\n…（已截断 ${cut} 行，共 ${lines.length} 行，${hint}）\n${tail.join("\n")}`;
}

function renderReadStub(text: string): string {
	const lines = text.split("\n");
	return `[输出已淘汰：${kb(text.length)} / ${lines.length} 行。需要时可用 read(offset=1, limit=200) 分页重读恢复]`;
}

function renderCmdStub(text: string): string {
	const lines = text.split("\n");
	const tail = lines.slice(-STUB_TAIL);
	return `${tail.join("\n")}\n[以上为尾部输出，完整 ${lines.length} 行 / ${kb(text.length)} 已淘汰，请查看日志或执行回执，不要重跑可能有副作用的命令]`;
}

function renderExternalStub(text: string, toolName: string | undefined): string {
	const first = firstLineOf(text);
	if (toolName === "webfetch") {
		return `[输出已淘汰：${kb(text.length)}。标题/首行：“${first}”。URL 见上方调用参数，可重新 fetch（内容可能已变化）]`;
	}
	return `[输出已淘汰：${kb(text.length)}。首行：“${first}”。请查询保存的结果或回执；仅在确认只读时重新获取]`;
}

function renderEditWriteStub(text: string): string {
	const lines = text.split("\n");
	const tail = lines.slice(-STUB_TAIL);
	return `${tail.join("\n")}\n[以上为尾部输出，完整 ${lines.length} 行 / ${kb(text.length)} 已淘汰，需要时可用相同参数重读文件]`;
}

function appendRereadHint(rendered: string, toolCallId: string | undefined): string {
	const id = toolCallId?.trim();
	if (!id) return rendered;
	return `${rendered}\n[toolCallId=${id}; use read_tool_output to inspect range]`;
}

function renderToolResultText(info: EvapPartInfo, level: EvapLevel, config: EvapConfig): string {
	const text = info.text ?? "";
	let rendered: string;
	if (level === "snip") {
		rendered =
			info.cls === "read" ? renderReadSnip(text) : renderCmdSnip(text, config, info.cls === "external");
	} else {
		switch (info.cls) {
			case "read":
				rendered = renderReadStub(text);
				break;
			case "external":
				rendered = renderExternalStub(text, info.toolName);
				break;
			case "editWrite":
				rendered = renderEditWriteStub(text);
				break;
			default:
				rendered = renderCmdStub(text);
				break;
		}
	}
	return appendRereadHint(rendered, info.toolCallId);
}

function renderFold(text: string): string {
	const parts = text.split("```");
	const out: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i] ?? "";
		if (i % 2 === 0) {
			out.push(part);
			continue;
		}
		const lines = part.split("\n");
		if (part.length >= FOLD_BLOCK_MIN_BYTES && lines.length > 7) {
			const tailNl = part.endsWith("\n") ? "\n" : "";
			out.push(
				`${lines.slice(0, FOLD_HEAD_LINES).join("\n")}\n…（代码块已折叠，共 ${lines.length} 行）${tailNl}`,
			);
		} else {
			out.push(part);
		}
	}
	return out.join("```");
}

function renderTrim(text: string): string {
	const sents = text.split(/(?<=[。！？.!?\n])/);
	const kept = sents.slice(0, 2).join("");
	const rest = text.length - kept.length;
	return `${kept}…（后文 ${rest} 字已省略）`;
}

/** 按决策替换消息内容；无决策的消息保持原对象，整体无蒸发时返回原数组引用 */
export function rebuildWire(
	messages: EvapWireMessage[],
	parts: EvapPartInfo[],
	decisions: EvapDecisionMap,
	config: EvapConfig,
): EvapWireMessage[] {
	const byMessage = new Map<number, EvapPartInfo[]>();
	let anyDecision = false;
	for (const p of parts) {
		const d = decisions.get(p.key);
		if (!d) continue;
		anyDecision = true;
		let arr = byMessage.get(p.messageIndex);
		if (!arr) {
			arr = [];
			byMessage.set(p.messageIndex, arr);
		}
		arr.push(p);
	}
	if (!anyDecision) return messages;

	const out = messages.slice();
	for (const [messageIndex, msgParts] of byMessage) {
		const msg = messages[messageIndex];
		if (!msg) continue;
		const role = (msg as { role?: unknown }).role;
		if (role === "user") {
			const content = msg.content;
			const copy = { ...msg } as EvapWireMessage & { content: unknown };
			if (typeof content === "string") {
				const p = msgParts.find((x) => x.kind === "userString");
				copy.content = p ? renderFold(p.text ?? "") : content;
			} else if (Array.isArray(content)) {
				copy.content = content.map((b, i) => {
					const p = msgParts.find((x) => x.blockIndex === i);
					if (!p) return b;
					if (p.kind === "userImage") return { type: "text", text: IMAGE_STUB_TEXT };
					return replaceTextBlock(b as EvapTextBlock, renderFold(p.text ?? ""));
				});
			}
			out[messageIndex] = copy;
		} else if (role === "toolResult") {
			const content = msg.content;
			if (!Array.isArray(content)) continue;
			const textPart = msgParts.find((x) => x.kind === "trText");
			const anchor = textPart ? textPart.blockIndex : -1;
			const newContent: unknown[] = [];
			for (let i = 0; i < content.length; i++) {
				const b = content[i];
				const p = msgParts.find((x) => x.blockIndex === i);
				if (p && p.kind === "trImage") {
					newContent.push({ type: "text", text: IMAGE_STUB_TEXT });
					continue;
				}
				if (textPart && isEvapTextBlock(b)) {
					if (i === anchor) {
						const d = decisions.get(textPart.key);
						if (d) {
							newContent.push(replaceTextBlock(b, renderToolResultText(textPart, d.level, config)));
							continue;
						}
					}
					continue;
				}
				newContent.push(b);
			}
			out[messageIndex] = { ...msg, content: newContent } as EvapWireMessage;
		} else if (role === "assistant") {
			const content = msg.content;
			if (!Array.isArray(content)) continue;
			const copy = { ...msg } as EvapWireMessage & { content: unknown };
			copy.content = content.map((b, i) => {
				const p = msgParts.find((x) => x.blockIndex === i && x.cls === "assistantText");
				if (!p) return b;
				return replaceTextBlock(b as EvapTextBlock, renderTrim(p.text ?? ""));
			});
			out[messageIndex] = copy;
		}
	}
	return out;
}
