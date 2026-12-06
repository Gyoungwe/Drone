import "../knowledge/knowledge-reader.css";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useT } from "../../i18n";
import { PdfPageStage, PdfToolbar } from "../knowledge/PdfNoteReader";
import { SelectionFloatBar } from "../knowledge/ReaderHighlightBar";
import { SafeMarkdownBody } from "../reader/SafeMarkdownBody";
import { useTextAnnotations } from "../reader/use-text-annotations";
import { LiteratureAnnotationsOverlay } from "./LiteratureAnnotationsOverlay";
import {
	LiteratureEmptyState,
	type OpenLiteraturePaper,
	ReaderStatus,
	type SharedCanvasCallbacks,
	useCanvasSelectionFlow,
	useMarkdownContent,
} from "./LiteratureCanvasParts";
import {
	buildPdfParallelBlocks,
	LiteratureParallelView,
	splitMarkdownBlocks,
} from "./LiteratureParallelView";
import { extractMarkdownSections, usePdfSections } from "./literature-sections";
import { usePassageJump } from "./passage-jump";
import { TranslationPopover } from "./TranslationPopover";
import { useLitPdfReaderState } from "./use-lit-pdf-reader";

export { LiteratureEmptyState, type OpenLiteraturePaper };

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
	const ta = useTextAnnotations({
		docId: `lit:${paper.path}`,
		paperPath: paper.path,
		selectionRef: stageRef,
		pageOrRange: `p.${st.page}`,
		contentKey,
	});
	const flow = useCanvasSelectionFlow(ta, props);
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
		() => onHighlightsSync(ta.highlights, ta.removeHighlight),
		[ta.highlights, ta.removeHighlight, onHighlightsSync],
	);
	return { stageRef, canvasRef, st, ta, flow };
}

function PdfLiteratureCanvas(props: SharedCanvasCallbacks) {
	const t = useT();
	const unavailable = t("memoryPage.v2.reader.pdfUnavailable");
	const { stageRef, canvasRef, st, ta, flow } = usePdfCanvasState(props, unavailable);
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
				pageAnnotations={ta.pageAnnotations}
				pendingQuote={flow.pendingQuote}
				onClearPendingQuote={() => flow.setPendingQuote("")}
				onAddTextNote={flow.handleAddTextNote}
				onRemoveAnnotation={ta.removeAnnotation}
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
					hl={ta}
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
	const ta = useTextAnnotations({
		docId: `lit:${paper.path}`,
		paperPath: paper.path,
		selectionRef: containerRef,
		annotationRef: bodyRef,
		pageOrRange: "MD",
		contentKey: content?.length ?? 0,
	});
	const flow = useCanvasSelectionFlow(ta, props);
	const sections = useMemo(() => (content ? extractMarkdownSections(content) : []), [content]);
	const parallelBlocks = useMemo(
		() => (props.parallelMode && content ? splitMarkdownBlocks(content) : []),
		[content, props.parallelMode],
	);
	useEffect(() => onSections(sections), [onSections, sections]);
	usePassageJump(bodyRef, props.jumpTarget, content !== null, String(content?.length ?? 0));
	useEffect(
		() => onHighlightsSync(ta.highlights, ta.removeHighlight),
		[ta.highlights, ta.removeHighlight, onHighlightsSync],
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
				selection={ta.selection}
				onHighlight={ta.addHighlight}
				onClear={ta.clearSelection}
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
				pageAnnotations={ta.pageAnnotations}
				pendingQuote={flow.pendingQuote}
				onClearPendingQuote={() => flow.setPendingQuote("")}
				onAddTextNote={flow.handleAddTextNote}
				onRemoveAnnotation={ta.removeAnnotation}
			/>
			<SafeMarkdownBody bodyRef={bodyRef} content={content} />
		</article>
	);
}

export function LiteratureCanvas(props: SharedCanvasCallbacks) {
	if (props.paper.ext === "PDF") return <PdfLiteratureCanvas {...props} />;
	return <MdLiteratureCanvas {...props} />;
}
