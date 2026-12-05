import { type RefObject, useEffect, useRef } from "react";
import { pulseSnippetHighlight, scrollToSnippet } from "../knowledge/use-reader-highlights";

/** 「跳至原文」请求：page 为 PDF 目标页（MD 为 null），text 为原文片段或章节标题。 */
export interface PassageJumpTarget {
	page: number | null;
	text: string;
	nonce: number;
}

const MAX_ATTEMPTS = 3;

export function parsePageNum(pageOrRange: string): number | null {
	const m = /^p\.(\d+)$/i.exec(pageOrRange.trim());
	return m ? Number(m[1]) : null;
}

/**
 * 画布侧消费跳转请求：内容就绪（readyKey 变化）后匹配原文 → await 平滑滚动 → 1.8s 脉冲高亮。
 * PDF 翻页后文本层先短暂保留旧页 spans，故未命中时允许随 readyKey 变化重试数次。
 */
export function usePassageJump(
	rootRef: RefObject<HTMLElement | null>,
	target: PassageJumpTarget | null | undefined,
	ready: boolean,
	readyKey: string,
) {
	const attemptRef = useRef({ nonce: -1, count: 0, done: false });
	const cancelPulseRef = useRef<() => void>(() => undefined);

	useEffect(() => {
		void readyKey;
		const root = rootRef.current;
		if (!target || !ready || !root) return;
		const state = attemptRef.current;
		if (state.nonce !== target.nonce) attemptRef.current = { nonce: target.nonce, count: 0, done: false };
		const current = attemptRef.current;
		if (current.done || current.count >= MAX_ATTEMPTS) return;
		current.count += 1;
		if (!target.text.trim()) {
			current.done = true;
			return;
		}
		const nonce = target.nonce;
		void scrollToSnippet(root, target.text).then((range) => {
			if (!range || attemptRef.current.nonce !== nonce) return;
			attemptRef.current.done = true;
			cancelPulseRef.current();
			cancelPulseRef.current = pulseSnippetHighlight(range);
		});
	}, [rootRef, target, ready, readyKey]);

	useEffect(() => () => cancelPulseRef.current(), []);
}

/** 右栏聚焦：切换页签后把带 data-trail-id 的卡片平滑滚入视口。 */
export function useTrailFocus(
	containerRef: RefObject<HTMLElement | null>,
	focus: { id: string; nonce: number } | null | undefined,
) {
	useEffect(() => {
		if (!focus) return;
		const el = containerRef.current?.querySelector<HTMLElement>(`[data-trail-id="${focus.id}"]`);
		if (!el) return;
		void el.scrollIntoView({ behavior: "smooth", block: "nearest" });
	}, [containerRef, focus]);
}
