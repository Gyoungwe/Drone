import { useState } from "react";
import { useT } from "../../i18n";

/** 看不见或会改变显示方向的字符：C0/C1 控制符（保留换行与制表）、零宽字符、双向控制符、BOM、标签字符。 */
function isHiddenChar(code: number): boolean {
	return (
		(code < 0x20 && code !== 0x0a && code !== 0x09) ||
		(code >= 0x7f && code <= 0x9f) ||
		code === 0x061c ||
		(code >= 0xe0000 && code <= 0xe007f) ||
		(code >= 0x200b && code <= 0x200f) ||
		(code >= 0x202a && code <= 0x202e) ||
		(code >= 0x2060 && code <= 0x2069) ||
		code === 0xfeff
	);
}

/**
 * 来自 bot 的文字（标签、摘要、意见、路径、记忆正文）只当纯文本：去掉控制字符；`oneLine` 时把换行、
 * 制表与行 / 段分隔符压成空格，伪造不出新的一行。
 */
export function cleanBotText(text: string, oneLine = false): string {
	let out = "";
	for (const ch of text.replaceAll(/\r\n?/gu, "\n")) {
		const code = ch.codePointAt(0) ?? 0;
		if (oneLine && (code === 0x0a || code === 0x09 || code === 0x2028 || code === 0x2029)) out += " ";
		else if (!isHiddenChar(code)) out += ch;
	}
	return oneLine ? out.replaceAll(/ {2,}/gu, " ").trim() : out;
}

/**
 * 纯文本显示 bot 写的内容：React 文本节点（不解析链接、不渲染标记），长词可断行不撑破布局，
 * 超过 `limit` 字截断并可展开；展开后在限高区域里滚动。
 */
export function BotText({
	text,
	oneLine = false,
	limit = 400,
	className = "",
}: {
	text: string;
	oneLine?: boolean;
	limit?: number;
	className?: string;
}) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const clean = cleanBotText(text, oneLine);
	const long = clean.length > limit;
	const shown = long && !open ? `${clean.slice(0, limit)}…` : clean;
	return (
		<span
			className={`min-w-0 break-words [overflow-wrap:anywhere] ${oneLine ? "" : "whitespace-pre-wrap"} ${className}`}
			data-bot-text=""
		>
			<span className={open ? "block max-h-64 overflow-y-auto" : undefined}>{shown}</span>
			{long && (
				<button
					type="button"
					className="ml-1 rounded px-1 text-[11px] text-ink-faint hover:bg-hover hover:text-ink"
					aria-expanded={open}
					onClick={() => setOpen((value) => !value)}
				>
					{open ? t("handoffs.text.less") : t("handoffs.text.more")}
				</button>
			)}
		</span>
	);
}
