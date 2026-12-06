import "../knowledge/knowledge-reader.css";
import type { LiteratureTranslateMode } from "@drone/shared";
import MarkdownRender from "markstream-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripYamlFrontmatter } from "../../lib/format";
import { PdfPageStage, PdfToolbar } from "../knowledge/PdfNoteReader";
import { SelectionFloatBar } from "../knowledge/ReaderHighlightBar";
import type { ReaderHighlight } from "../knowledge/types";
import { type ActiveSelection, useReaderHighlights } from "../knowledge/use-reader-highlights";
import { MetaTag, V2Button } from "../primitives";
import { LiteratureAnnotationsOverlay } from "./LiteratureAnnotationsOverlay";
import {
	buildPdfParallelBlocks,
	LiteratureParallelView,
	splitMarkdownBlocks,
} from "./LiteratureParallelView";
import { type AnnotationToolState, useLiteratureAnnotations } from "./literature-annotations";
import { extractMarkdownSections, type PaperSection, usePdfSections } from "./literature-sections";
import type { RecentPaper } from "./literature-storage";
import { type PassageJumpTarget, usePassageJump } from "./passage-jump";
import { TranslationPopover } from "./TranslationPopover";
import { useInlineTranslation } from "./use-inline-translation";
import { useLitPdfReaderState } from "./use-lit-pdf-reader";
import type { TranslationPlacement } from "./use-literature-prefs";

export interface OpenLiteraturePaper {
	path: string;
	title: string;
	ext: "PDF" | "MD";
	cwd?: string;
	initialPage?: number;
}

interface SharedCanvasCallbacks {
	paper: OpenLiteraturePaper;
	selectionTranslateEnabled: boolean;
	translationPlacement: TranslationPlacement;
	highlightOnTranslate: boolean;
	parallelMode: boolean;
	annotationTool: AnnotationToolState;
	jumpTarget?: PassageJumpTarget | null;
	onPageMeta: (page: number, numPages: number | null) => void;
	onHighlightsSync: (items: readonly ReaderHighlight[], removeFn: (id: string) => void) => void;
	onSections: (sections: readonly PaperSection[]) => void;
	onTranslate: (selection: ActiveSelection, mode: LiteratureTranslateMode) => void;
	onSaveMemory: (text: string, pageOrRange: string, translation?: string) => void;
	onAskDragonfly: (selection: { text: string; pageOrRange: string }) => void;
}

type ReaderHl = ReturnType<typeof useReaderHighlights>;
type LitAnn = ReturnType<typeof useLiteratureAnnotations>;

/** 统一处理划词标记（高亮/下划线/文字批注）与划词翻译去向（原文旁浮卡 / 右边栏）。 */
function useCanvasSelectionFlow(hl: ReaderHl, ann: LitAnn, props: SharedCanvasCallbacks) {
	const { highlightOnTranslate, onTranslate, translationPlacement, annotationTool } = props;
	const { addHighlight, clearSelection } = hl;
	const inlineTr = useInlineTranslation({ title: props.paper.title });
	const [pendingQuote, setPendingQuote] = useState("");
	const lastHandledRef = useRef("");

	const translate = useCallback(
		(selection: ActiveSelection, mode: LiteratureTranslateMode) => {
			if (highlightOnTranslate) addHighlight(selection.text, selection.pageOrRange);
			clearSelection();
			if (translationPlacement === "inline") {
				inlineTr.translate(selection, mode);
			} else {
				onTranslate(selection, mode);
			}
		},
		[addHighlight, clearSelection, highlightOnTranslate, inlineTr, onTranslate, translationPlacement],
	);

	useEffect(() => {
		const sel = hl.selection;
		if (!sel) {
			lastHandledRef.current = "";
			return;
		}
		const key = `${annotationTool.mode}:${sel.pageOrRange}:${sel.text}`;
		if (lastHandledRef.current === key) return;
		if (annotationTool.mode === "highlight") {
			lastHandledRef.current = key;
			ann.addAnnotation({
				kind: "highlight",
				text: sel.text,
				color: annotationTool.highlightColor,
				pageOrRange: sel.pageOrRange,
			});
			clearSelection();
		} else if (annotationTool.mode === "underline") {
			lastHandledRef.current = key;
			ann.addAnnotation({
				kind: "underline",
				text: sel.text,
				color: annotationTool.underlineColor,
				width: annotationTool.underlineWidth,
				pageOrRange: sel.pageOrRange,
			});
			clearSelection();
		} else if (annotationTool.mode === "text") {
			lastHandledRef.current = key;
			setPendingQuote(sel.text);
			clearSelection();
		}
	}, [ann, annotationTool, clearSelection, hl.selection]);

	const handleAddTextNote = useCallback(
		(note: string, quote: string) => {
			ann.addAnnotation({
				kind: "text",
				text: quote,
				note,
				color: annotationTool.highlightColor,
			});
		},
		[ann, annotationTool.highlightColor],
	);

	return { translate, inlineTr, pendingQuote, setPendingQuote, handleAddTextNote };
}

function useMarkdownContent(
	paper: OpenLiteraturePaper,
	onPageMeta: SharedCanvasCallbacks["onPageMeta"],
	unavailable: string,
) {
	const [content, setContent] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		let cancelled = false;
		setContent(null);
		setError(null);
		onPageMeta(1, null);
		void getPi()
			.previewFile(paper.path, paper.cwd, false)
			.then((res) => {
				if (cancelled) return;
				if (typeof res.text !== "string") throw new Error(unavailable);
				setContent(stripYamlFrontmatter(res.text));
			})
			.catch((reason: unknown) => {
				if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
			});
		return () => {
			cancelled = true;
		};
	}, [onPageMeta, paper.cwd, paper.path, unavailable]);
	return { content, error };
}

function usePdfCanvasState(props: SharedCanvasCallbacks, unavailable: string) {
	const { paper, jumpTarget, onPageMeta, onHighlightsSync, onSections } = props;
	const stageRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const resolveRoot = useCallback(() => Promise.resolve(paper.cwd ?? null), [paper.cwd]);
	const st = useLitPdfReaderState(
		paper.path,
		resolveRoot,
		unavailable,
		stageRef,
		canvasRef,
		paper.initialPage ?? 1,
		props.parallelMode ? "parallel" : "single",
	);
	const contentKey = `${st.pdf ? "ready" : "loading"}:${st.page}:${st.scale}:${st.spans.length}`;
	const hl = useReaderHighlights(`lit:${paper.path}`, stageRef, `p.${st.page}`, contentKey);
	const ann = useLiteratureAnnotations(paper.path, stageRef, `p.${st.page}`, contentKey);
	const flow = useCanvasSelectionFlow(hl, ann, props);
	const sections = usePdfSections(st.pdf);
	useEffect(() => onSections(sections), [onSections, sections]);
	useEffect(() => onPageMeta(st.page, st.pdf?.numPages ?? null), [onPageMeta, st.page, st.pdf?.numPages]);
	const targetPage = jumpTarget?.page ?? null;
	const targetNonce = jumpTarget?.nonce ?? 0;
	useEffect(() => {
		void targetNonce;
		if (targetPage === null) return;
		const max = st.pdf?.numPages ?? targetPage;
		st.setPage(Math.min(Math.max(1, targetPage), Math.max(1, max)));
	}, [targetNonce, targetPage, st.pdf?.numPages, st.setPage]);
	const onTargetPage = targetPage === null || st.page === targetPage;
	usePassageJump(stageRef, jumpTarget, Boolean(st.pdf) && !st.rendering && onTargetPage, contentKey);
	useEffect(
		() => onHighlightsSync(hl.highlights, hl.removeHighlight),
		[hl.highlights, hl.removeHighlight, onHighlightsSync],
	);
	return { stageRef, canvasRef, st, hl, ann, flow };
}

function ReaderStatus({ text, isError }: { text: string; isError?: boolean }) {
	return (
		<div className={`v2-kn-pdf-state${isError ? " is-error" : ""}`} role={isError ? "alert" : "status"}>
			{text}
		</div>
	);
}

function PdfLiteratureCanvas(props: SharedCanvasCallbacks) {
	const t = useT();
	const unavailable = t("memoryPage.v2.reader.pdfUnavailable");
	const { stageRef, canvasRef, st, hl, ann, flow } = usePdfCanvasState(props, unavailable);
	const parallelBlocks = useMemo(
		() => (props.parallelMode ? buildPdfParallelBlocks(st.spans, st.figures, st.pageSize, st.page) : []),
		[props.parallelMode, st.figures, st.page, st.pageSize, st.spans],
	);

	if (st.loading) return <ReaderStatus text={t("memoryPage.v2.reader.pdfLoading")} />;
	if (st.error || !st.pdf) return <ReaderStatus text={st.error ?? unavailable} isError />;
	return (
		<div className="v2-lit-pdf-wrap" data-testid="lit-pdf-canvas">
			<PdfToolbar
				page={st.page}
				numPages={st.pdf.numPages}
				scale={st.scale}
				fitWidth={st.fitWidth}
				rendering={st.rendering}
				onPage={st.setPage}
				onScale={st.onScale}
				onFitWidth={st.onFitWidth}
			/>
			<LiteratureAnnotationsOverlay
				tool={props.annotationTool}
				pageAnnotations={ann.pageAnnotations}
				pendingQuote={flow.pendingQuote}
				onClearPendingQuote={() => flow.setPendingQuote("")}
				onAddTextNote={flow.handleAddTextNote}
				onRemoveAnnotation={ann.removeAnnotation}
			/>
			{props.parallelMode ? (
				<LiteratureParallelView
					paperPath={props.paper.path}
					paperTitle={props.paper.title}
					pageLabel={`p.${st.page}`}
					blocks={parallelBlocks}
					pdfCanvasRef={canvasRef}
					pdfPageSize={st.pageSize}
					pdfRendering={st.rendering}
				/>
			) : (
				<PdfPageStage
					stageRef={stageRef}
					canvasRef={canvasRef}
					page={st.page}
					numPages={st.pdf.numPages}
					pageSize={st.pageSize}
					spans={st.spans}
					hl={hl}
					translation={flow.inlineTr}
					hideTranslationPopover={!props.selectionTranslateEnabled || props.translationPlacement !== "inline"}
					onTranslate={props.selectionTranslateEnabled ? flow.translate : undefined}
					onSaveSelectionMemory={(text, loc) => props.onSaveMemory(text, loc)}
					onSaveTranslatedMemory={({ sourceText, pageOrRange, result }) =>
						props.onSaveMemory(sourceText, pageOrRange, result.translation)
					}
					onAskDragonfly={props.onAskDragonfly}
				/>
			)}
		</div>
	);
}

function MdLiteratureCanvas(props: SharedCanvasCallbacks) {
	const { paper, onPageMeta, onHighlightsSync, onSections, onSaveMemory, onAskDragonfly } = props;
	const t = useT();
	const containerRef = useRef<HTMLDivElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const { content, error } = useMarkdownContent(paper, onPageMeta, t("literature.mdUnavailable"));
	const hl = useReaderHighlights(`lit:${paper.path}`, containerRef, "MD", content?.length ?? 0);
	const ann = useLiteratureAnnotations(paper.path, bodyRef, "MD", content?.length ?? 0);
	const flow = useCanvasSelectionFlow(hl, ann, props);
	const sections = useMemo(() => (content ? extractMarkdownSections(content) : []), [content]);
	const parallelBlocks = useMemo(
		() => (props.parallelMode && content ? splitMarkdownBlocks(content) : []),
		[content, props.parallelMode],
	);
	useEffect(() => onSections(sections), [onSections, sections]);
	usePassageJump(bodyRef, props.jumpTarget, content !== null, String(content?.length ?? 0));
	useEffect(
		() => onHighlightsSync(hl.highlights, hl.removeHighlight),
		[hl.highlights, hl.removeHighlight, onHighlightsSync],
	);

	if (error) return <ReaderStatus text={error} isError />;
	if (content === null) return <ReaderStatus text={t("literature.mdLoading")} />;
	if (props.parallelMode) {
		return (
			<div className="v2-lit-md-parallel-wrap" data-testid="lit-md-canvas">
				<LiteratureParallelView
					paperPath={paper.path}
					paperTitle={paper.title}
					pageLabel="MD"
					blocks={parallelBlocks}
				/>
			</div>
		);
	}
	return (
		<article ref={containerRef} className="v2-lit-md-stage" data-testid="lit-md-canvas" data-page-range="MD">
			<SelectionFloatBar
				selection={hl.selection}
				onHighlight={hl.addHighlight}
				onClear={hl.clearSelection}
				onTranslate={props.selectionTranslateEnabled ? flow.translate : undefined}
				onSaveMemory={(text, loc) => onSaveMemory(text, loc)}
				onAskDragonfly={onAskDragonfly}
			/>
			{props.selectionTranslateEnabled && props.translationPlacement === "inline" && (
				<TranslationPopover
					state={flow.inlineTr.active}
					onClose={flow.inlineTr.close}
					onRetry={flow.inlineTr.retry}
					onSaveMemory={({ sourceText, pageOrRange, result }) =>
						onSaveMemory(sourceText, pageOrRange, result.translation)
					}
				/>
			)}
			<LiteratureAnnotationsOverlay
				tool={props.annotationTool}
				pageAnnotations={ann.pageAnnotations}
				pendingQuote={flow.pendingQuote}
				onClearPendingQuote={() => flow.setPendingQuote("")}
				onAddTextNote={flow.handleAddTextNote}
				onRemoveAnnotation={ann.removeAnnotation}
			/>
			<div ref={bodyRef} className="v2-kn-md-body markdown-body select-text">
				<MarkdownRender content={content} final fade={false} deferNodesUntilVisible={false} />
			</div>
		</article>
	);
}

export function LiteratureEmptyState({
	recent,
	onPickFile,
	onOpenRecent,
}: {
	recent: readonly RecentPaper[];
	onPickFile: () => void;
	onOpenRecent: (item: RecentPaper) => void;
}) {
	const t = useT();
	return (
		<div className="v2-lit-empty" data-testid="lit-empty-state">
			<svg
				className="v2-lit-botanical"
				width="64"
				height="64"
				viewBox="0 0 64 64"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.25"
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden="true"
			>
				<path d="M12 48c0-18 14-30 20-32 6 2 20 14 20 32M32 16v36M32 28c-6-2-10-6-12-10M32 34c6-2 10-6 12-10M16 52h32" />
			</svg>
			<h2 className="v2-lit-empty-title">{t("literature.empty.title")}</h2>
			<p className="v2-lit-empty-desc">{t("literature.empty.desc")}</p>
			<div className="v2-lit-empty-actions">
				<V2Button variant="primary" size="md" onClick={onPickFile}>
					{t("literature.empty.pickButton")}
				</V2Button>
			</div>
			<p className="v2-lit-empty-hint">{t("literature.empty.dropHint")}</p>
			{recent.length > 0 && (
				<section className="v2-lit-recent-box" aria-label={t("literature.empty.recentHeading")}>
					<h3>{t("literature.empty.recentHeading")}</h3>
					<ul>
						{recent.slice(0, 6).map((item) => (
							<li key={item.path}>
								<button type="button" className="v2-lit-recent-item" onClick={() => onOpenRecent(item)}>
									<MetaTag>{item.ext}</MetaTag>
									<span className="v2-lit-recent-name">{item.title}</span>
								</button>
							</li>
						))}
					</ul>
				</section>
			)}
		</div>
	);
}

export function LiteratureCanvas(props: SharedCanvasCallbacks) {
	if (props.paper.ext === "PDF") return <PdfLiteratureCanvas {...props} />;
	return <MdLiteratureCanvas {...props} />;
}
