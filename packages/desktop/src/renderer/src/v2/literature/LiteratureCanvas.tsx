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
import { usePdfReaderState } from "../knowledge/use-pdf-reader";
import { type ActiveSelection, useReaderHighlights } from "../knowledge/use-reader-highlights";
import { extractMarkdownSections, type PaperSection, usePdfSections } from "./literature-sections";
import type { RecentPaper } from "./literature-storage";
import { type PassageJumpTarget, usePassageJump } from "./passage-jump";

export interface OpenLiteraturePaper {
	path: string;
	title: string;
	ext: "PDF" | "MD";
	cwd?: string;
	initialPage?: number;
}

interface SharedCanvasCallbacks {
	paper: OpenLiteraturePaper;
	autoTranslate: boolean;
	/** 译后高亮：划词翻译 / 精解触发时同步把原文句子标进正文高亮。 */
	highlightOnTranslate: boolean;
	jumpTarget?: PassageJumpTarget | null;
	onPageMeta: (page: number, numPages: number | null) => void;
	onHighlightsSync: (items: readonly ReaderHighlight[], removeFn: (id: string) => void) => void;
	onSections: (sections: readonly PaperSection[]) => void;
	/** 划词「译 / 释」：不弹浮层，直接交给右栏阅读足迹。 */
	onTranslate: (selection: ActiveSelection, mode: LiteratureTranslateMode) => void;
	onSaveMemory: (text: string, pageOrRange: string, translation?: string) => void;
	onAskDragonfly: (selection: { text: string; pageOrRange: string }) => void;
}

type ReaderHl = ReturnType<typeof useReaderHighlights>;

/** 统一划词翻译出口：按「译后高亮」开关标记正文 → 清掉选区浮条 → 交给右栏。 */
function useSelectionTranslate(hl: ReaderHl, props: SharedCanvasCallbacks) {
	const { highlightOnTranslate, onTranslate } = props;
	const { addHighlight, clearSelection } = hl;
	const translate = useCallback(
		(selection: ActiveSelection, mode: LiteratureTranslateMode) => {
			if (highlightOnTranslate) addHighlight(selection.text, selection.pageOrRange);
			clearSelection();
			onTranslate(selection, mode);
		},
		[addHighlight, clearSelection, highlightOnTranslate, onTranslate],
	);
	useAutoTranslateSelection(props.autoTranslate, hl.selection, translate);
	return translate;
}

function useAutoTranslateSelection(
	autoTranslate: boolean,
	selection: ReaderHl["selection"],
	translate: (selection: ActiveSelection, mode: LiteratureTranslateMode) => void,
) {
	const lastAutoRef = useRef("");
	useEffect(() => {
		if (!selection) {
			lastAutoRef.current = "";
			return;
		}
		if (!autoTranslate) return;
		const key = `${selection.pageOrRange}:${selection.text}`;
		if (lastAutoRef.current === key) return;
		lastAutoRef.current = key;
		translate(selection, "translate");
	}, [autoTranslate, selection, translate]);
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
	const st = usePdfReaderState(
		paper.path,
		resolveRoot,
		unavailable,
		stageRef,
		canvasRef,
		paper.initialPage ?? 1,
	);
	const hl = useReaderHighlights(
		`lit:${paper.path}`,
		stageRef,
		`p.${st.page}`,
		`${st.pdf ? "ready" : "loading"}:${st.page}:${st.scale}:${st.spans.length}`,
	);
	const translate = useSelectionTranslate(hl, props);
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
	usePassageJump(
		stageRef,
		jumpTarget,
		Boolean(st.pdf) && !st.rendering && onTargetPage,
		`${st.page}:${st.rendering}:${st.spans.length}:${st.scale}`,
	);
	useEffect(
		() => onHighlightsSync(hl.highlights, hl.removeHighlight),
		[hl.highlights, hl.removeHighlight, onHighlightsSync],
	);
	return { stageRef, canvasRef, st, hl, translate };
}

function PdfLiteratureCanvas(props: SharedCanvasCallbacks) {
	const t = useT();
	const unavailable = t("memoryPage.v2.reader.pdfUnavailable");
	const { stageRef, canvasRef, st, hl, translate } = usePdfCanvasState(props, unavailable);

	if (st.loading)
		return (
			<div className="v2-kn-pdf-state" role="status">
				{t("memoryPage.v2.reader.pdfLoading")}
			</div>
		);
	if (st.error || !st.pdf)
		return (
			<div className="v2-kn-pdf-state is-error" role="alert">
				{st.error ?? unavailable}
			</div>
		);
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
			<PdfPageStage
				stageRef={stageRef}
				canvasRef={canvasRef}
				page={st.page}
				numPages={st.pdf.numPages}
				pageSize={st.pageSize}
				spans={st.spans}
				hl={hl}
				hideTranslationPopover
				onTranslate={translate}
				onSaveSelectionMemory={(text, loc) => props.onSaveMemory(text, loc)}
				onAskDragonfly={props.onAskDragonfly}
			/>
		</div>
	);
}

function MdLiteratureCanvas(props: SharedCanvasCallbacks) {
	const { paper, onPageMeta, onHighlightsSync, onSections, onSaveMemory, onAskDragonfly } = props;
	const t = useT();
	const containerRef = useRef<HTMLDivElement>(null);
	const { content, error } = useMarkdownContent(paper, onPageMeta, t("literature.mdUnavailable"));
	const hl = useReaderHighlights(`lit:${paper.path}`, containerRef, "MD", content?.length ?? 0);
	const translate = useSelectionTranslate(hl, props);
	const sections = useMemo(() => (content ? extractMarkdownSections(content) : []), [content]);
	useEffect(() => onSections(sections), [onSections, sections]);
	usePassageJump(containerRef, props.jumpTarget, content !== null, String(content?.length ?? 0));
	useEffect(
		() => onHighlightsSync(hl.highlights, hl.removeHighlight),
		[hl.highlights, hl.removeHighlight, onHighlightsSync],
	);

	if (error)
		return (
			<div className="v2-kn-pdf-state is-error" role="alert">
				{error}
			</div>
		);
	if (content === null)
		return (
			<div className="v2-kn-pdf-state" role="status">
				{t("literature.mdLoading")}
			</div>
		);
	return (
		<article ref={containerRef} className="v2-lit-md-stage" data-testid="lit-md-canvas" data-page-range="MD">
			<SelectionFloatBar
				selection={hl.selection}
				onHighlight={hl.addHighlight}
				onClear={hl.clearSelection}
				onTranslate={translate}
				onSaveMemory={(text, loc) => onSaveMemory(text, loc)}
				onAskDragonfly={onAskDragonfly}
			/>
			<div className="v2-kn-md-body markdown-body select-text">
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
				<path d="M12 48c0-18 14-30 20-32 6 2 20 14 20 32" />
				<path d="M32 16v36" />
				<path d="M32 28c-6-2-10-6-12-10" />
				<path d="M32 34c6-2 10-6 12-10" />
				<path d="M16 52h32" />
			</svg>
			<h2 className="v2-lit-empty-title">{t("literature.empty.title")}</h2>
			<p className="v2-lit-empty-desc">{t("literature.empty.desc")}</p>
			<div className="v2-lit-empty-actions">
				<button type="button" className="v2-cap-btn is-primary" onClick={onPickFile}>
					{t("literature.empty.pickButton")}
				</button>
			</div>
			<p className="v2-lit-empty-hint">{t("literature.empty.dropHint")}</p>
			{recent.length > 0 && (
				<section className="v2-lit-recent-box" aria-label={t("literature.empty.recentHeading")}>
					<h3>{t("literature.empty.recentHeading")}</h3>
					<ul>
						{recent.slice(0, 6).map((item) => (
							<li key={item.path}>
								<button type="button" className="v2-lit-recent-item" onClick={() => onOpenRecent(item)}>
									<span className="v2-lit-ext-tag">{item.ext}</span>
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
