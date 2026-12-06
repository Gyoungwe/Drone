import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PdfTextSpan } from "../knowledge/use-pdf-reader";
import { useLitCopy } from "./literature-copy";
import { useTranslationModelStore } from "./translation-model-store";
import { requestLiteratureTranslation } from "./use-inline-translation";

export interface ParallelBlock {
	id: string;
	index: number;
	sourceText: string;
	isHeading: boolean;
}

/** 将 Markdown 正文拆分为 1:1 对照段落块。 */
export function splitMarkdownBlocks(markdown: string): ParallelBlock[] {
	const raw = markdown
		.split(/\n{2,}/)
		.map((chunk) => chunk.trim())
		.filter(Boolean);
	return raw.map((chunk, index) => {
		const isHeading = /^#{1,6}\s+/.test(chunk);
		const clean = isHeading ? chunk.replace(/^#{1,6}\s+/, "").trim() : chunk;
		return { id: `md-${index}`, index, sourceText: clean, isHeading };
	});
}

/** 将 PDF 当前页文本 spans 按垂直行距聚合为可读段落块，供 1:1 对照翻译。 */
export function groupPdfSpansToBlocks(spans: readonly PdfTextSpan[], page: number): ParallelBlock[] {
	if (spans.length === 0) return [];
	const sorted = spans.toSorted((a, b) => (Math.abs(a.top - b.top) > 6 ? a.top - b.top : a.left - b.left));
	const blocks: ParallelBlock[] = [];
	let currentText = "";
	let lastBottom = sorted[0]?.top ?? 0;
	let lastFont = sorted[0]?.fontSize ?? 12;

	const flush = () => {
		const trimmed = currentText.replaceAll(/\s+/g, " ").trim();
		if (trimmed.length >= 2) {
			blocks.push({
				id: `p${page}-${blocks.length}`,
				index: blocks.length,
				sourceText: trimmed,
				isHeading: lastFont >= 15 && trimmed.length < 140,
			});
		}
		currentText = "";
	};

	for (const span of sorted) {
		const gap = span.top - lastBottom;
		const paragraphBreak = gap > Math.max(14, lastFont * 1.45) || currentText.length > 520;
		if (currentText && paragraphBreak) flush();
		currentText = currentText ? `${currentText} ${span.str}` : span.str;
		lastBottom = span.top + span.fontSize;
		lastFont = span.fontSize;
	}
	flush();
	return blocks;
}

const parallelCache = new Map<string, string>();

interface ParallelTranslationState {
	translations: Record<string, string>;
	errors: Record<string, string>;
	loadingIds: Record<string, boolean>;
	retranslate: () => void;
}

function useParallelBlockTranslations(
	paperPath: string,
	paperTitle: string,
	blocks: readonly ParallelBlock[],
): ParallelTranslationState {
	const modelRef = useTranslationModelStore((s) => s.modelRef);
	const [translations, setTranslations] = useState<Record<string, string>>({});
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [loadingIds, setLoadingIds] = useState<Record<string, boolean>>({});
	const [nonce, setNonce] = useState(0);

	const retranslate = useCallback(() => {
		for (const block of blocks) {
			parallelCache.delete(`${paperPath}|${modelRef}|${block.sourceText}`);
		}
		setTranslations({});
		setErrors({});
		setNonce((n) => n + 1);
	}, [blocks, modelRef, paperPath]);

	useEffect(() => {
		let cancelled = false;
		const initial: Record<string, string> = {};
		const pending: ParallelBlock[] = [];
		for (const block of blocks) {
			const key = `${paperPath}|${modelRef}|${block.sourceText}`;
			const cached = parallelCache.get(key);
			if (cached) initial[block.id] = cached;
			else pending.push(block);
		}
		setTranslations(initial);
		setErrors({});
		if (pending.length === 0) {
			setLoadingIds({});
			return;
		}
		const loadingMap: Record<string, boolean> = {};
		for (const b of pending) loadingMap[b.id] = true;
		setLoadingIds(loadingMap);

		let cursor = 0;
		const worker = async () => {
			while (!cancelled && cursor < pending.length) {
				const block = pending[cursor++];
				if (!block) break;
				try {
					const res = await requestLiteratureTranslation({
						text: block.sourceText,
						mode: "translate",
						modelRef,
						title: paperTitle,
						bypassCache: nonce > 0,
					});
					if (cancelled) return;
					const key = `${paperPath}|${modelRef}|${block.sourceText}`;
					parallelCache.set(key, res.translation);
					setTranslations((prev) => ({ ...prev, [block.id]: res.translation }));
				} catch (err: unknown) {
					if (cancelled) return;
					const msg = err instanceof Error ? err.message : String(err);
					setErrors((prev) => ({ ...prev, [block.id]: msg }));
				} finally {
					if (!cancelled) {
						setLoadingIds((prev) => {
							const next = { ...prev };
							delete next[block.id];
							return next;
						});
					}
				}
			}
		};

		void Promise.all([worker(), worker()]);
		return () => {
			cancelled = true;
		};
	}, [blocks, modelRef, nonce, paperPath, paperTitle]);

	return { translations, errors, loadingIds, retranslate };
}

export interface LiteratureParallelViewProps {
	paperPath: string;
	paperTitle: string;
	pageLabel: string;
	blocks: readonly ParallelBlock[];
}

function ParallelColumns(props: {
	blocks: readonly ParallelBlock[];
	hoveredIndex: number | null;
	setHoveredIndex: React.Dispatch<React.SetStateAction<number | null>>;
	translations: Record<string, string>;
	errors: Record<string, string>;
	loadingIds: Record<string, boolean>;
	leftRef: React.RefObject<HTMLDivElement | null>;
	rightRef: React.RefObject<HTMLDivElement | null>;
	syncScroll: (source: "left" | "right") => void;
}) {
	const copy = useLitCopy();
	return (
		<div className="v2-lit-parallel-grid">
			<div
				ref={props.leftRef}
				className="v2-lit-parallel-col is-source"
				data-testid="lit-parallel-source-col"
				onScroll={() => props.syncScroll("left")}
			>
				<div className="v2-lit-parallel-col-head">{copy.parallel.originalHeading}</div>
				{props.blocks.map((block) => {
					const active = props.hoveredIndex === block.index;
					return (
						/* biome-ignore lint/a11y/noStaticElementInteractions: paired hover sync between source and translated blocks */
						<div
							key={block.id}
							className={`v2-lit-parallel-block${block.isHeading ? " is-heading" : ""}${active ? " is-synced-hover" : ""}`}
							data-testid={`lit-parallel-src-${block.index}`}
							data-synced-hover={active ? "true" : "false"}
							onMouseEnter={() => props.setHoveredIndex(block.index)}
							onMouseLeave={() => props.setHoveredIndex((cur) => (cur === block.index ? null : cur))}
						>
							<span className="v2-lit-parallel-idx">{block.index + 1}</span>
							<p className="v2-lit-parallel-text">{block.sourceText}</p>
						</div>
					);
				})}
			</div>
			<div
				ref={props.rightRef}
				className="v2-lit-parallel-col is-translated"
				data-testid="lit-parallel-trans-col"
				onScroll={() => props.syncScroll("right")}
			>
				<div className="v2-lit-parallel-col-head">{copy.parallel.translatedHeading}</div>
				{props.blocks.map((block) => {
					const active = props.hoveredIndex === block.index;
					const translated = props.translations[block.id];
					const err = props.errors[block.id];
					const loading = Boolean(props.loadingIds[block.id]);
					return (
						/* biome-ignore lint/a11y/noStaticElementInteractions: paired hover sync between source and translated blocks */
						<div
							key={block.id}
							className={`v2-lit-parallel-block${block.isHeading ? " is-heading" : ""}${active ? " is-synced-hover" : ""}`}
							data-testid={`lit-parallel-tgt-${block.index}`}
							data-synced-hover={active ? "true" : "false"}
							onMouseEnter={() => props.setHoveredIndex(block.index)}
							onMouseLeave={() => props.setHoveredIndex((cur) => (cur === block.index ? null : cur))}
						>
							<span className="v2-lit-parallel-idx">{block.index + 1}</span>
							{translated ? (
								<p className="v2-lit-parallel-text">{translated}</p>
							) : err ? (
								<p className="v2-lit-parallel-err">{err}</p>
							) : (
								<p className="v2-lit-parallel-loading">{loading ? copy.parallel.translating : "…"}</p>
							)}
						</div>
					);
				})}
			</div>
		</div>
	);
}

/** 全文 1:1 左右双栏对照阅读：等宽布局、双向悬停同步高亮、滚动位置联动。 */
export function LiteratureParallelView({
	paperPath,
	paperTitle,
	pageLabel,
	blocks,
}: LiteratureParallelViewProps) {
	const copy = useLitCopy();
	const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
	const leftRef = useRef<HTMLDivElement>(null);
	const rightRef = useRef<HTMLDivElement>(null);
	const syncingRef = useRef<"left" | "right" | null>(null);
	const { translations, errors, loadingIds, retranslate } = useParallelBlockTranslations(
		paperPath,
		paperTitle,
		blocks,
	);
	const doneCount = useMemo(
		() => blocks.filter((b) => Boolean(translations[b.id])).length,
		[blocks, translations],
	);
	const anyLoading = Object.keys(loadingIds).length > 0;
	const syncScroll = useCallback((source: "left" | "right") => {
		if (syncingRef.current && syncingRef.current !== source) return;
		const from = source === "left" ? leftRef.current : rightRef.current;
		const to = source === "left" ? rightRef.current : leftRef.current;
		if (!from || !to) return;
		const maxFrom = from.scrollHeight - from.clientHeight;
		const maxTo = to.scrollHeight - to.clientHeight;
		if (maxFrom <= 0 || maxTo <= 0) return;
		syncingRef.current = source;
		to.scrollTop = (from.scrollTop / maxFrom) * maxTo;
		requestAnimationFrame(() => {
			if (syncingRef.current === source) syncingRef.current = null;
		});
	}, []);
	if (blocks.length === 0) {
		return (
			<div className="v2-lit-parallel-empty" data-testid="lit-parallel-view">
				<p>{copy.parallel.emptyPage}</p>
			</div>
		);
	}
	return (
		<section className="v2-lit-parallel" data-testid="lit-parallel-view" aria-label={copy.parallel.label}>
			<header className="v2-lit-parallel-bar">
				<div className="v2-lit-parallel-meta">
					<span className="v2-lit-ext-tag">{pageLabel}</span>
					<span className="v2-lit-parallel-tip">{copy.parallel.hoverTip}</span>
				</div>
				<div className="v2-lit-parallel-meta">
					<span className="v2-lit-parallel-progress" data-testid="lit-parallel-progress">
						{anyLoading
							? `${copy.parallel.translating} ${copy.parallel.progress(doneCount, blocks.length)}`
							: copy.parallel.progress(doneCount, blocks.length)}
					</span>
					<button
						type="button"
						className="v2-cap-btn is-small"
						data-testid="lit-parallel-retranslate"
						onClick={retranslate}
					>
						{copy.parallel.retranslate}
					</button>
				</div>
			</header>
			<ParallelColumns
				blocks={blocks}
				hoveredIndex={hoveredIndex}
				setHoveredIndex={setHoveredIndex}
				translations={translations}
				errors={errors}
				loadingIds={loadingIds}
				leftRef={leftRef}
				rightRef={rightRef}
				syncScroll={syncScroll}
			/>
		</section>
	);
}
