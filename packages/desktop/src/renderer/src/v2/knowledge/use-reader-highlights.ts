import { type RefObject, useCallback, useEffect, useState } from "react";
import type { ReaderHighlight } from "./types";

/**
 * 阅读器划词高亮与选区浮条 Hook：
 * - 优先使用现代 CSS Custom Highlight API（TreeWalker 收集文本节点 + CSS.highlights.set("drone-reader-hl")）
 * - 按 docId 持久化在 localStorage，同时供 MD 与 PDF 文本层复用
 */

const STORAGE_KEY = "drone:v2:reader-highlights";
const HIGHLIGHT_NAME = "drone-reader-hl";
const EMPTY_HIGHLIGHTS: ReaderHighlight[] = [];

export interface ActiveSelection {
	text: string;
	pageOrRange: string;
	top: number;
	left: number;
	containerWidth?: number;
}

/** Clamp a horizontally centered floating overlay (`translateX(-50%)`) within `[margin, containerWidth - margin]`. */
export function clampFloatingLeft(
	rawLeft: number,
	containerWidth: number | undefined,
	halfWidth: number,
	margin = 12,
): number {
	if (!containerWidth || containerWidth <= 0) return Math.max(margin, rawLeft);
	const minLeft = margin + halfWidth;
	const maxLeft = containerWidth - margin - halfWidth;
	if (maxLeft <= minLeft) return containerWidth / 2;
	return Math.min(Math.max(minLeft, rawLeft), maxLeft);
}

export function readStoredHighlights(): Record<string, ReaderHighlight[]> {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		if (!raw) return {};
		const parsed: unknown = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? (parsed as Record<string, ReaderHighlight[]>) : {};
	} catch {
		return {};
	}
}

export function writeStoredHighlights(map: Record<string, ReaderHighlight[]>): void {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
	} catch {
		// quota or private mode
	}
}

function collectTextNodes(root: HTMLElement): Text[] {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const nodes: Text[] = [];
	let current = walker.nextNode();
	while (current) {
		if (current.nodeType === Node.TEXT_NODE && current.textContent?.trim()) {
			nodes.push(current as Text);
		}
		current = walker.nextNode();
	}
	return nodes;
}

function buildRanges(root: HTMLElement, snippets: readonly string[]): Range[] {
	if (!snippets.length) return [];
	const textNodes = collectTextNodes(root);
	const ranges: Range[] = [];
	for (const snippet of snippets) {
		const needle = snippet.trim().toLowerCase();
		if (needle.length < 2) continue;
		for (const node of textNodes) {
			const hay = (node.textContent ?? "").toLowerCase();
			let pos = hay.indexOf(needle);
			while (pos !== -1) {
				const range = new Range();
				range.setStart(node, pos);
				range.setEnd(node, pos + needle.length);
				ranges.push(range);
				pos = hay.indexOf(needle, pos + needle.length);
			}
		}
	}
	return ranges;
}

export function applyReaderHighlightRanges(
	root: HTMLElement | null,
	items: readonly ReaderHighlight[],
): void {
	if (typeof CSS === "undefined" || !("highlights" in CSS) || typeof Highlight === "undefined") return;
	const registry = CSS.highlights;
	registry.delete(HIGHLIGHT_NAME);
	if (!root || items.length === 0) return;
	const ranges = buildRanges(
		root,
		items.map((item) => item.text),
	);
	if (ranges.length > 0) registry.set(HIGHLIGHT_NAME, new Highlight(...ranges));
}

export function clearReaderHighlightRegistry(): void {
	if (typeof CSS !== "undefined" && "highlights" in CSS) CSS.highlights.delete(HIGHLIGHT_NAME);
}

const TARGET_HIGHLIGHT_NAME = "drone-reader-target";

/** 去空白后按字符映射回文本节点，兼容 PDF 文本层逐 span 断开与中英文混排。 */
export function findSnippetRange(root: HTMLElement, snippet: string): Range | null {
	const needle = snippet.replaceAll(/\s+/g, "").toLowerCase();
	if (needle.length < 2) return null;
	const map: Array<{ node: Text; offset: number }> = [];
	let hay = "";
	for (const node of collectTextNodes(root)) {
		const text = node.textContent ?? "";
		for (let i = 0; i < text.length; i += 1) {
			const ch = text[i] ?? "";
			if (/\s/.test(ch)) continue;
			hay += ch.toLowerCase();
			map.push({ node, offset: i });
		}
	}
	const probes = [needle, needle.slice(0, 48), needle.slice(-48)];
	for (const probe of probes) {
		if (probe.length < 2) continue;
		const pos = hay.indexOf(probe);
		const start = map[pos];
		const end = map[pos + probe.length - 1];
		if (pos === -1 || !start || !end) continue;
		const range = new Range();
		range.setStart(start.node, start.offset);
		range.setEnd(end.node, end.offset + 1);
		return range;
	}
	return null;
}

/** 以 CSS Custom Highlight 对命中原文施加短暂脉冲，返回取消函数。 */
export function pulseSnippetHighlight(range: Range, durationMs = 1800): () => void {
	if (typeof CSS === "undefined" || !("highlights" in CSS) || typeof Highlight === "undefined") {
		return () => undefined;
	}
	const target = new Highlight(range);
	CSS.highlights.set(TARGET_HIGHLIGHT_NAME, target);
	const clear = () => {
		if (CSS.highlights.get(TARGET_HIGHLIGHT_NAME) === target) CSS.highlights.delete(TARGET_HIGHLIGHT_NAME);
	};
	const timer = window.setTimeout(clear, durationMs);
	return () => {
		window.clearTimeout(timer);
		clear();
	};
}

/** 平滑滚动到原文片段（等待滚动 Promise 完成），返回命中的 Range；未命中返回 null。 */
export async function scrollToSnippet(root: HTMLElement, snippet: string): Promise<Range | null> {
	const range = findSnippetRange(root, snippet);
	const host = range?.startContainer.parentElement;
	if (!range || !host) return null;
	await host.scrollIntoView({ behavior: "smooth", block: "center" });
	return range;
}

function resolvePageLabel(node: Node | null, fallback: string): string {
	const el = node instanceof Element ? node : node?.parentElement;
	return el?.closest("[data-page-range]")?.getAttribute("data-page-range") || fallback;
}

export function readSelectionIn(root: HTMLElement | null, fallbackPage: string): ActiveSelection | null {
	const sel = window.getSelection();
	if (!root || !sel || sel.isCollapsed || sel.rangeCount === 0) return null;
	const text = sel.toString().trim();
	if (text.length < 2) return null;
	const range = sel.getRangeAt(0);
	if (!root.contains(range.commonAncestorContainer)) return null;
	const rect = range.getBoundingClientRect();
	const box = root.getBoundingClientRect();
	const scrollTop = root.scrollTop || 0;
	const scrollLeft = root.scrollLeft || 0;
	return {
		text,
		pageOrRange: resolvePageLabel(range.commonAncestorContainer, fallbackPage),
		top: Math.max(8, rect.top - box.top + scrollTop - 42),
		left: Math.min(
			Math.max(12, rect.left - box.left + scrollLeft + rect.width / 2),
			Math.max(12, Math.max(box.width, root.scrollWidth || box.width) - 12),
		),
		containerWidth: box.width,
	};
}

export function useReaderHighlights(
	docId: string,
	containerRef: RefObject<HTMLElement | null>,
	defaultPage: string,
	contentKey?: string | number,
) {
	const [allMap, setAllMap] = useState<Record<string, ReaderHighlight[]>>(() => readStoredHighlights());
	const [selection, setSelection] = useState<ActiveSelection | null>(null);
	const highlights = allMap[docId] ?? EMPTY_HIGHLIGHTS;

	useEffect(() => {
		void docId;
		void defaultPage;
		setSelection(null);
	}, [docId, defaultPage]);

	useEffect(() => {
		void contentKey;
		applyReaderHighlightRanges(containerRef.current, highlights);
		return () => clearReaderHighlightRegistry();
	}, [containerRef, highlights, contentKey]);

	useEffect(() => {
		void contentKey;
		const root = containerRef.current;
		if (!root) return;
		const onEvent = () => setSelection(readSelectionIn(containerRef.current, defaultPage));
		root.addEventListener("mouseup", onEvent);
		root.addEventListener("keyup", onEvent);
		return () => {
			root.removeEventListener("mouseup", onEvent);
			root.removeEventListener("keyup", onEvent);
		};
	}, [containerRef, defaultPage, contentKey]);

	const clearSelection = useCallback(() => {
		setSelection(null);
		window.getSelection()?.removeAllRanges();
	}, []);

	const addHighlight = useCallback(
		(text: string, pageOrRange: string) => {
			const trimmed = text.trim();
			if (!trimmed) return;
			setAllMap((prev) => {
				const existing = prev[docId] ?? [];
				if (existing.some((h) => h.text === trimmed && h.pageOrRange === pageOrRange)) return prev;
				const item: ReaderHighlight = {
					id: `hl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
					docId,
					text: trimmed,
					pageOrRange,
					createdAt: Date.now(),
				};
				const next = { ...prev, [docId]: [item, ...existing] };
				writeStoredHighlights(next);
				return next;
			});
		},
		[docId],
	);

	const removeHighlight = useCallback(
		(id: string) => {
			setAllMap((prev) => {
				const next = { ...prev, [docId]: (prev[docId] ?? []).filter((item) => item.id !== id) };
				writeStoredHighlights(next);
				return next;
			});
		},
		[docId],
	);

	return { highlights, selection, clearSelection, addHighlight, removeHighlight };
}
