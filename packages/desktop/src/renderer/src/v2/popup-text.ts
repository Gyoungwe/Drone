/**
 * 弹层正文的轻量 Markdown：只认弹层里真会出现的几种写法——段落（段内换行保留）、
 * **加粗**、`行内代码`、「- / * / 1.」列表、``` 代码块。不做链接与 HTML，避免把插件/agent
 * 文本渲染成可点击或可注入的内容。
 */

export type PopupInline = { kind: "text" | "strong" | "code"; text: string };
export type PopupBlock =
	| { kind: "p"; inlines: PopupInline[] }
	| { kind: "list"; ordered: boolean; items: PopupInline[][] }
	| { kind: "code"; text: string };

const INLINE = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g;
const BULLET = /^\s*[-*]\s+/;
const NUMBERED = /^\s*\d+[.)]\s+/;

export function parseInlines(text: string): PopupInline[] {
	return text
		.split(INLINE)
		.filter((part) => part !== "")
		.map((part): PopupInline => {
			if (part.startsWith("**") && part.endsWith("**") && part.length > 4)
				return { kind: "strong", text: part.slice(2, -2) };
			if (part.startsWith("`") && part.endsWith("`") && part.length > 2)
				return { kind: "code", text: part.slice(1, -1) };
			return { kind: "text", text: part };
		});
}

function parseParagraph(chunk: string): PopupBlock {
	const lines = chunk.split("\n");
	const ordered = lines.every((line) => NUMBERED.test(line));
	if (ordered || lines.every((line) => BULLET.test(line))) {
		const marker = ordered ? NUMBERED : BULLET;
		return { kind: "list", ordered, items: lines.map((line) => parseInlines(line.replace(marker, ""))) };
	}
	return { kind: "p", inlines: parseInlines(chunk) };
}

export function parsePopupText(source: string): PopupBlock[] {
	const blocks: PopupBlock[] = [];
	// 奇数段是 ``` 围栏内的代码
	source.split(/^```[^\n]*\n?/m).forEach((segment, index) => {
		if (index % 2 === 1) {
			const code = segment.replace(/\n$/, "");
			if (code) blocks.push({ kind: "code", text: code });
			return;
		}
		for (const chunk of segment.split(/\n\s*\n/)) {
			const trimmed = chunk.replaceAll(/^\n+|\s+$/g, "");
			if (trimmed) blocks.push(parseParagraph(trimmed));
		}
	});
	return blocks;
}
