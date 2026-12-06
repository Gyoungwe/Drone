import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLitCopy } from "./literature-copy";
import type { ParallelBlock } from "./pdf-layout-blocks";
import { useTranslationModelStore } from "./translation-model-store";
import { requestLiteratureTranslation } from "./use-inline-translation";

export {
	buildPdfParallelBlocks,
	groupPdfSpansToBlocks,
	type ParallelBlock,
	type ParallelBlockRole,
	splitMarkdownBlocks,
} from "./pdf-layout-blocks";

const parallelCache = new Map<string, string>();
const putParallelCache = (k: string, v: string) => {
	if (parallelCache.size >= 400) parallelCache.delete(parallelCache.keys().next().value as string);
	parallelCache.set(k, v);
};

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
	const bypassNextRef = useRef(false);

	const translatable = useMemo(
		() => blocks.filter((b) => b.role !== "figure" && b.sourceText.trim().length > 0),
		[blocks],
	);
	const retranslate = useCallback(() => {
		for (const block of translatable) parallelCache.delete(`${paperPath}|${modelRef}|${block.sourceText}`);
		bypassNextRef.current = true;
		setTranslations({});
		setErrors({});
		setNonce((n) => n + 1);
	}, [modelRef, paperPath, translatable]);

	useEffect(() => {
		void nonce;
		let cancelled = false;
		const bypassCache = bypassNextRef.current;
		bypassNextRef.current = false;
		const initial: Record<string, string> = {};
		const pending: ParallelBlock[] = [];
		for (const block of translatable) {
			const cached = parallelCache.get(`${paperPath}|${modelRef}|${block.sourceText}`);
			if (cached) initial[block.id] = cached;
			else pending.push(block);
		}
		setTranslations(initial);
		setErrors({});
		if (pending.length === 0) {
			setLoadingIds({});
			return;
		}
		setLoadingIds(Object.fromEntries(pending.map((b) => [b.id, true])));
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
						bypassCache,
					});
					if (cancelled) return;
					putParallelCache(`${paperPath}|${modelRef}|${block.sourceText}`, res.translation);
					setTranslations((prev) => ({ ...prev, [block.id]: res.translation }));
				} catch (err: unknown) {
					if (!cancelled)
						setErrors((prev) => ({ ...prev, [block.id]: err instanceof Error ? err.message : String(err) }));
				} finally {
					if (!cancelled)
						setLoadingIds((prev) => {
							const { [block.id]: _, ...rest } = prev;
							return rest;
						});
				}
			}
		};
		void Promise.all([worker(), worker()]);
		return () => {
			cancelled = true;
		};
	}, [modelRef, nonce, paperPath, paperTitle, translatable]);

	return { translations, errors, loadingIds, retranslate };
}

export interface LiteratureParallelViewProps {
	paperPath: string;
	paperTitle: string;
	pageLabel: string;
	blocks: readonly ParallelBlock[];
	pdfCanvasRef?: RefObject<HTMLCanvasElement | null>;
	pdfPageSize?: { width: number; height: number };
	pdfRendering?: boolean;
}

function PdfSourceCanvasColumn(props: {
	blocks: readonly ParallelBlock[];
	hoveredIndex: number | null;
	pdfCanvasRef: RefObject<HTMLCanvasElement | null>;
	pdfPageSize?: { width: number; height: number };
	onHover: (index: number, source: "left" | "right") => void;
	onLeave: (index: number) => void;
}) {
	const frameStyle = props.pdfPageSize
		? { aspectRatio: `${props.pdfPageSize.width} / ${props.pdfPageSize.height}` }
		: undefined;
	return (
		<div className="v2-lit-parallel-pdf-stage" data-testid="lit-parallel-pdf-stage">
			<div className="v2-lit-parallel-pdf-frame" style={frameStyle}>
				<canvas
					ref={props.pdfCanvasRef}
					className="v2-lit-parallel-pdf-canvas"
					data-fit-container="true"
					data-testid="lit-parallel-pdf-canvas"
				/>
				<div className="v2-lit-parallel-hotspot-layer">
					{props.blocks.map((block) => {
						if (!block.bbox) return null;
						const active = props.hoveredIndex === block.index;
						return (
							/* biome-ignore lint/a11y/noStaticElementInteractions: paired hover sync between PDF canvas hotspot and translated block */
							<div
								key={block.id}
								className={`v2-lit-parallel-hotspot is-role-${block.role}${active ? " is-synced-hover" : ""}`}
								style={{
									left: `${block.bbox.left * 100}%`,
									top: `${block.bbox.top * 100}%`,
									width: `${block.bbox.width * 100}%`,
									height: `${block.bbox.height * 100}%`,
								}}
								data-testid={`lit-parallel-src-${block.index}`}
								data-block-role={block.role}
								data-synced-hover={active ? "true" : "false"}
								onMouseEnter={() => props.onHover(block.index, "left")}
								onMouseLeave={() => props.onLeave(block.index)}
							/>
						);
					})}
				</div>
			</div>
		</div>
	);
}

function TranslatedBlockContent(props: {
	block: ParallelBlock;
	translated?: string;
	error?: string;
	loading: boolean;
	translatingLabel: string;
}) {
	const { block, translated, error, loading, translatingLabel } = props;
	if (block.role === "figure" && block.imageDataUrl) {
		return (
			<figure className="v2-lit-parallel-figure">
				<img
					src={block.imageDataUrl}
					alt={`Figure ${block.index + 1}`}
					className="v2-lit-parallel-figure-img"
					data-testid={`lit-parallel-figure-${block.index}`}
				/>
			</figure>
		);
	}
	if (!translated) {
		if (error) return <p className="v2-lit-parallel-err">{error}</p>;
		return <p className="v2-lit-parallel-loading">{loading ? translatingLabel : "…"}</p>;
	}
	if (block.role === "article-title") return <h1 className="v2-lit-parallel-text">{translated}</h1>;
	if (block.role === "section-heading") return <h2 className="v2-lit-parallel-text">{translated}</h2>;
	return <p className="v2-lit-parallel-text">{translated}</p>;
}

interface ParallelColumnsProps
	extends Pick<LiteratureParallelViewProps, "blocks" | "pdfCanvasRef" | "pdfPageSize" | "pdfRendering"> {
	hoveredIndex: number | null;
	translations: Record<string, string>;
	errors: Record<string, string>;
	loadingIds: Record<string, boolean>;
	leftRef: RefObject<HTMLDivElement | null>;
	rightRef: RefObject<HTMLDivElement | null>;
	rightBlockRefs: RefObject<Map<number, HTMLDivElement>>;
	onHover: (index: number, source: "left" | "right") => void;
	onLeave: (index: number) => void;
	syncScroll: (source: "left" | "right") => void;
}

function ParallelSourceColumn(props: ParallelColumnsProps) {
	const copy = useLitCopy();
	return (
		<div
			ref={props.leftRef}
			className={`v2-lit-parallel-col is-source${props.pdfCanvasRef ? " is-pdf-canvas" : ""}`}
			data-testid="lit-parallel-source-col"
			onScroll={() => props.syncScroll("left")}
		>
			<div className="v2-lit-parallel-col-head">{copy.parallel.originalHeading}</div>
			{props.pdfCanvasRef ? (
				<PdfSourceCanvasColumn
					blocks={props.blocks}
					hoveredIndex={props.hoveredIndex}
					pdfCanvasRef={props.pdfCanvasRef}
					pdfPageSize={props.pdfPageSize}
					onHover={props.onHover}
					onLeave={props.onLeave}
				/>
			) : (
				props.blocks.map((block) => {
					const active = props.hoveredIndex === block.index;
					return (
						/* biome-ignore lint/a11y/noStaticElementInteractions: paired hover sync between source and translated blocks */
						<div
							key={block.id}
							className={`v2-lit-parallel-block is-role-${block.role}${block.isHeading ? " is-heading" : ""}${active ? " is-synced-hover" : ""}`}
							data-testid={`lit-parallel-src-${block.index}`}
							data-block-role={block.role}
							data-synced-hover={active ? "true" : "false"}
							onMouseEnter={() => props.onHover(block.index, "left")}
							onMouseLeave={() => props.onLeave(block.index)}
						>
							<span className="v2-lit-parallel-idx">{block.index + 1}</span>
							<p className="v2-lit-parallel-text">{block.sourceText}</p>
						</div>
					);
				})
			)}
		</div>
	);
}

function ParallelTranslatedColumn(props: ParallelColumnsProps) {
	const copy = useLitCopy();
	return (
		<div
			ref={props.rightRef}
			className="v2-lit-parallel-col is-translated"
			data-testid="lit-parallel-trans-col"
			onScroll={() => props.syncScroll("right")}
		>
			<div className="v2-lit-parallel-col-head">{copy.parallel.translatedHeading}</div>
			{props.blocks.length === 0 ? (
				<p className="v2-lit-parallel-empty">
					{props.pdfRendering ? copy.parallel.translating : copy.parallel.emptyPage}
				</p>
			) : (
				props.blocks.map((block) => {
					const active = props.hoveredIndex === block.index;
					return (
						/* biome-ignore lint/a11y/noStaticElementInteractions: paired hover sync between source and translated blocks */
						<div
							key={block.id}
							ref={(el) => {
								if (el) props.rightBlockRefs.current.set(block.index, el);
								else props.rightBlockRefs.current.delete(block.index);
							}}
							className={`v2-lit-parallel-block is-role-${block.role}${block.isHeading ? " is-heading" : ""}${active ? " is-synced-hover" : ""}`}
							data-testid={`lit-parallel-tgt-${block.index}`}
							data-block-role={block.role}
							data-synced-hover={active ? "true" : "false"}
							onMouseEnter={() => props.onHover(block.index, "right")}
							onMouseLeave={() => props.onLeave(block.index)}
						>
							<span className="v2-lit-parallel-idx" aria-hidden="true">
								{block.index + 1}
							</span>
							<TranslatedBlockContent
								block={block}
								translated={props.translations[block.id]}
								error={props.errors[block.id]}
								loading={Boolean(props.loadingIds[block.id])}
								translatingLabel={copy.parallel.translating}
							/>
						</div>
					);
				})
			)}
		</div>
	);
}

function useParallelScrollSync() {
	const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
	const leftRef = useRef<HTMLDivElement>(null);
	const rightRef = useRef<HTMLDivElement>(null);
	const rightBlockRefs = useRef<Map<number, HTMLDivElement>>(new Map());
	const syncingRef = useRef<"left" | "right" | null>(null);
	const suppressRightUntil = useRef(0);
	const onHover = useCallback((index: number, source: "left" | "right") => {
		setHoveredIndex(index);
		if (source === "left") {
			suppressRightUntil.current = Date.now() + 450;
			rightBlockRefs.current.get(index)?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
		}
	}, []);
	const onLeave = useCallback((index: number) => setHoveredIndex((cur) => (cur === index ? null : cur)), []);
	const syncScroll = useCallback((source: "left" | "right") => {
		if (source === "right" && Date.now() < suppressRightUntil.current) return;
		if (syncingRef.current && syncingRef.current !== source) return;
		const [from, to] =
			source === "left" ? [leftRef.current, rightRef.current] : [rightRef.current, leftRef.current];
		if (!from || !to) return;
		const [maxFrom, maxTo] = [from.scrollHeight - from.clientHeight, to.scrollHeight - to.clientHeight];
		if (maxFrom <= 0 || maxTo <= 0) return;
		syncingRef.current = source;
		to.scrollTop = (from.scrollTop / maxFrom) * maxTo;
		requestAnimationFrame(() => {
			if (syncingRef.current === source) syncingRef.current = null;
		});
	}, []);
	return { hoveredIndex, leftRef, rightRef, rightBlockRefs, onHover, onLeave, syncScroll };
}

/** 全文 1:1 左右双栏对照阅读：左侧原汁原味 PDF 画布 + 热区，右侧保留原图与出版物标题层级的译文流。 */
export function LiteratureParallelView(props: LiteratureParallelViewProps) {
	const { paperPath, paperTitle, pageLabel, blocks, pdfCanvasRef, pdfPageSize, pdfRendering } = props;
	const copy = useLitCopy();
	const sync = useParallelScrollSync();
	const { translations, errors, loadingIds, retranslate } = useParallelBlockTranslations(
		paperPath,
		paperTitle,
		blocks,
	);
	const translatableCount = useMemo(
		() => blocks.filter((b) => b.role !== "figure" && b.sourceText.trim().length > 0).length,
		[blocks],
	);
	const doneCount = useMemo(
		() => blocks.filter((b) => b.role !== "figure" && Boolean(translations[b.id])).length,
		[blocks, translations],
	);
	if (!pdfCanvasRef && blocks.length === 0)
		return (
			<div className="v2-lit-parallel-empty" data-testid="lit-parallel-view">
				<p>{copy.parallel.emptyPage}</p>
			</div>
		);
	const progressText =
		Object.keys(loadingIds).length > 0
			? `${copy.parallel.translating} ${copy.parallel.progress(doneCount, translatableCount)}`
			: copy.parallel.progress(doneCount, translatableCount);
	const colProps: ParallelColumnsProps = {
		blocks,
		pdfCanvasRef,
		pdfPageSize,
		pdfRendering,
		translations,
		errors,
		loadingIds,
		...sync,
	};
	return (
		<section className="v2-lit-parallel" data-testid="lit-parallel-view" aria-label={copy.parallel.label}>
			<header className="v2-lit-parallel-bar">
				<div className="v2-lit-parallel-meta">
					<span className="v2-lit-ext-tag">{pageLabel}</span>
					<span className="v2-lit-parallel-tip">{copy.parallel.hoverTip}</span>
				</div>
				<div className="v2-lit-parallel-meta">
					<span className="v2-lit-parallel-progress" data-testid="lit-parallel-progress">
						{progressText}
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
			<div className="v2-lit-parallel-grid">
				<ParallelSourceColumn {...colProps} />
				<ParallelTranslatedColumn {...colProps} />
			</div>
		</section>
	);
}
