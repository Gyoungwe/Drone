import type { LiteratureTranslateMode } from "@drone/shared";
import { type RefObject, useEffect, useRef } from "react";
import { useT } from "../../i18n";
import { TranslationPopover } from "../literature/TranslationPopover";
import { useInlineTranslation } from "../literature/use-inline-translation";
import { HighlightStrip, SelectionFloatBar } from "./ReaderHighlightBar";
import type { KbDocument } from "./types";
import type { KnView } from "./use-kn-view";
import { type PdfTextSpan, usePdfReaderState } from "./use-pdf-reader";
import { type ActiveSelection, useReaderHighlights } from "./use-reader-highlights";

/** 知识库 PDF 真渲染阅读器：支持 50%–250% 缩放、适应页宽、页码导航与可划词高亮文本层。 */

const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5] as const;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2.5;

interface PdfZoomProps {
	scale: number;
	fitWidth: boolean;
	rendering: boolean;
	onScale: (next: number) => void;
	onFitWidth: () => void;
}

function PdfZoomControls({ scale, fitWidth, rendering, onScale, onFitWidth }: PdfZoomProps) {
	const t = useT();
	const pct = Math.round(scale * 100);
	const stepDown = () => onScale(ZOOM_STEPS.findLast((s) => s < scale - 0.01) ?? ZOOM_MIN);
	const stepUp = () => onScale(ZOOM_STEPS.find((s) => s > scale + 0.01) ?? ZOOM_MAX);
	const isPreset = ZOOM_STEPS.includes(scale as (typeof ZOOM_STEPS)[number]);
	return (
		<div className="v2-kn-row">
			<button
				type="button"
				className="v2-cap-btn is-small"
				aria-label={t("memoryPage.v2.wiki.zoomOut")}
				disabled={scale <= ZOOM_MIN}
				onClick={stepDown}
			>
				−
			</button>
			<select
				className="v2-kn-pdf-zoom-select"
				aria-label={t("memoryPage.v2.reader.zoomSelect")}
				value={isPreset ? String(scale) : "custom"}
				onChange={(e) => {
					const val = Number(e.target.value);
					if (!Number.isNaN(val)) onScale(val);
				}}
			>
				{!isPreset && <option value="custom">{pct}%</option>}
				{ZOOM_STEPS.map((s) => (
					<option key={s} value={String(s)}>
						{Math.round(s * 100)}%
					</option>
				))}
			</select>
			<button
				type="button"
				className="v2-cap-btn is-small"
				aria-label={t("memoryPage.v2.wiki.zoomIn")}
				disabled={scale >= ZOOM_MAX}
				onClick={stepUp}
			>
				+
			</button>
			<button type="button" className="v2-cap-btn is-small" aria-pressed={fitWidth} onClick={onFitWidth}>
				{t("memoryPage.v2.reader.fitWidth")}
			</button>
			{rendering && (
				<span className="v2-kn-faint" role="status">
					{t("memoryPage.v2.reader.pdfRendering")}
				</span>
			)}
		</div>
	);
}

export function PdfToolbar(props: {
	page: number;
	numPages: number;
	scale: number;
	fitWidth: boolean;
	rendering: boolean;
	onPage: (next: number) => void;
	onScale: (next: number) => void;
	onFitWidth: () => void;
}) {
	const t = useT();
	const { page, numPages, onPage } = props;
	return (
		<div className="v2-kn-pdf-bar" role="toolbar" aria-label={t("memoryPage.v2.reader.pdfToolbar")}>
			<div className="v2-kn-row">
				<button
					type="button"
					className="v2-cap-btn is-small"
					disabled={page <= 1}
					onClick={() => onPage(page - 1)}
				>
					{t("memoryPage.v2.reader.prevPage")}
				</button>
				<span className="v2-kn-mono v2-kn-pdf-page-ind" aria-live="polite">
					{t("memoryPage.v2.reader.pageOf", { page, total: numPages })}
				</span>
				<button
					type="button"
					className="v2-cap-btn is-small"
					disabled={page >= numPages}
					onClick={() => onPage(page + 1)}
				>
					{t("memoryPage.v2.reader.nextPage")}
				</button>
			</div>
			<PdfZoomControls
				scale={props.scale}
				fitWidth={props.fitWidth}
				rendering={props.rendering}
				onScale={props.onScale}
				onFitWidth={props.onFitWidth}
			/>
		</div>
	);
}

export function PdfPageStage(props: {
	stageRef: RefObject<HTMLDivElement | null>;
	canvasRef: RefObject<HTMLCanvasElement | null>;
	page: number;
	numPages: number;
	pageSize: { width: number; height: number };
	spans: readonly PdfTextSpan[];
	doc?: KbDocument;
	view?: KnView;
	hl: ReturnType<typeof useReaderHighlights>;
	translation?: ReturnType<typeof useInlineTranslation>;
	/** 文献页等宿主自管译文去向时：不渲染浮动译文弹窗，划词「译 / 释」改走 onTranslate。 */
	hideTranslationPopover?: boolean;
	onTranslate?: (selection: ActiveSelection, mode: LiteratureTranslateMode) => void;
	onSaveSelectionMemory?: (text: string, pageOrRange: string) => void;
	onSaveTranslatedMemory?: (payload: {
		sourceText: string;
		pageOrRange: string;
		result: { translation: string; terms: Array<{ term: string; meaning: string }>; modelUsed: string };
	}) => void;
	onPinNote?: (payload: {
		sourceText: string;
		pageOrRange: string;
		mode: "translate" | "explain";
		result: { translation: string; terms: Array<{ term: string; meaning: string }>; modelUsed: string };
	}) => void;
	onAskDragonfly?: (selection: { text: string; pageOrRange: string }) => void;
}) {
	const t = useT();
	const {
		stageRef,
		canvasRef,
		page,
		numPages,
		pageSize,
		spans,
		doc,
		view,
		hl,
		translation,
		hideTranslationPopover,
		onSaveSelectionMemory,
		onSaveTranslatedMemory,
		onPinNote,
		onAskDragonfly,
	} = props;
	return (
		<div ref={stageRef} className="v2-kn-pdf-stage" data-page-range={`p.${page}`}>
			<SelectionFloatBar
				selection={hl.selection}
				doc={doc}
				view={view}
				onHighlight={hl.addHighlight}
				onClear={hl.clearSelection}
				onTranslate={
					props.onTranslate ?? (translation ? (sel, mode) => translation.translate(sel, mode) : undefined)
				}
				onSaveMemory={onSaveSelectionMemory}
				onAskDragonfly={onAskDragonfly}
			/>
			{translation && !hideTranslationPopover && (
				<TranslationPopover
					state={translation.active}
					onClose={translation.close}
					onRetry={translation.retry}
					onPinNote={onPinNote}
					onSaveMemory={onSaveTranslatedMemory}
				/>
			)}
			<div
				className="v2-kn-pdf-page"
				style={{ width: `${pageSize.width}px`, height: `${pageSize.height}px` }}
			>
				<canvas ref={canvasRef} aria-label={t("memoryPage.v2.reader.pageOf", { page, total: numPages })} />
				<div className="v2-kn-pdf-text-layer">
					{spans.map((s) => (
						<span
							key={s.key}
							style={{
								left: `${s.left}px`,
								top: `${s.top}px`,
								fontSize: `${s.fontSize}px`,
								...(s.width > 0 ? { minWidth: `${s.width}px` } : {}),
							}}
						>
							{s.str}
						</span>
					))}
				</div>
			</div>
		</div>
	);
}

export function PdfNoteReader({ view, doc, pdfPath }: { view: KnView; doc: KbDocument; pdfPath: string }) {
	const t = useT();
	const stageRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const unavailable = t("memoryPage.v2.reader.pdfUnavailable");
	const st = usePdfReaderState(pdfPath, view.actions.resolveVaultRoot, unavailable, stageRef, canvasRef);
	const hl = useReaderHighlights(
		doc.id,
		stageRef,
		`p.${st.page}`,
		`${st.pdf ? "ready" : "loading"}:${st.page}:${st.scale}:${st.spans.length}`,
	);
	const translation = useInlineTranslation({ title: doc.title });
	useEffect(() => {
		void doc.id;
		void st.page;
		translation.close();
	}, [doc.id, st.page, translation.close]);
	if (st.loading) {
		return (
			<div className="v2-kn-pdf-state" role="status">
				{t("memoryPage.v2.reader.pdfLoading")}
			</div>
		);
	}
	if (st.error || !st.pdf) {
		return (
			<div className="v2-kn-pdf-state is-error" role="alert">
				{st.error ?? unavailable}
			</div>
		);
	}
	return (
		<div className="v2-kn-pdf" data-testid="kn-pdf-reader">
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
			<HighlightStrip highlights={hl.highlights} doc={doc} view={view} onRemove={hl.removeHighlight} />
			<PdfPageStage
				stageRef={stageRef}
				canvasRef={canvasRef}
				page={st.page}
				numPages={st.pdf.numPages}
				pageSize={st.pageSize}
				spans={st.spans}
				doc={doc}
				view={view}
				hl={hl}
				translation={translation}
				onSaveTranslatedMemory={({ sourceText, pageOrRange, result }) => {
					void view.actions.saveSelectionMemory(doc, `${sourceText}\n\n${result.translation}`, pageOrRange);
				}}
			/>
		</div>
	);
}
