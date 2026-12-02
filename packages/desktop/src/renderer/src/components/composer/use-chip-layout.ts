import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { chipIndentPx, chipsFitInline, chipsTotalWidth } from "./slash-pill";

/**
 * 行首胶囊（slash / @ 子智能体 / @ 文件）的排布：测各胶囊宽度之和与正文宽度，
 * 放得下就内联在首行行首（textarea 用 text-indent 让位），放不下退为上方独立一行；
 * 同时按内容自动增高 textarea（上限 200px）。
 */
export function useChipLayout(options: {
	textareaRef: RefObject<HTMLTextAreaElement | null>;
	text: string;
	slashCommand: string | null;
	subagent: string | null;
	attachments: string[];
}) {
	const { textareaRef, text, slashCommand, subagent, attachments } = options;
	const chipsRef = useRef<HTMLDivElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const [chipMetrics, setChipMetrics] = useState({ chips: 0, body: 0 });
	const hasChips = Boolean(slashCommand) || Boolean(subagent) || attachments.length > 0;

	/** 胶囊测宽：各胶囊自身宽度之和（与内联/换行布局无关，两态切换不会互相抖动）+ 正文区宽度 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: 胶囊集合变化时重挂 ResizeObserver
	useLayoutEffect(() => {
		const chipsEl = chipsRef.current;
		const bodyEl = bodyRef.current;
		if (!chipsEl || !bodyEl) {
			setChipMetrics((m) => (m.chips === 0 && m.body === 0 ? m : { chips: 0, body: 0 }));
			return;
		}
		const measure = () => {
			const chips = chipsTotalWidth(
				Array.from(chipsEl.children).map((child) => child.getBoundingClientRect().width),
			);
			const body = bodyEl.clientWidth;
			setChipMetrics((m) => (m.chips === chips && m.body === body ? m : { chips, body }));
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(bodyEl);
		for (const child of Array.from(chipsEl.children)) observer.observe(child);
		return () => observer.disconnect();
	}, [hasChips, slashCommand, subagent, attachments]);

	const chipsInline = hasChips && chipsFitInline(chipMetrics.chips, chipMetrics.body);
	const textIndent = chipsInline ? chipIndentPx(chipMetrics.chips) : 0;

	// biome-ignore lint/correctness/useExhaustiveDependencies: 高度由文本 DOM 变化驱动，显式依赖 text 便于触发；缩进变化影响折行
	useEffect(() => {
		const el = textareaRef.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
	}, [text, textIndent]);

	return { chipsRef, bodyRef, hasChips, chipsInline, textIndent };
}
