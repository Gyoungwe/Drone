import type { LiteratureTranslateResult } from "@drone/shared";
import MarkdownRender from "markstream-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripYamlFrontmatter } from "../../lib/format";
import { PdfPageStage, PdfToolbar } from "../knowledge/PdfNoteReader";
import { SelectionFloatBar } from "../knowledge/ReaderHighlightBar";
import type { ReaderHighlight } from "../knowledge/types";
import { usePdfReaderState } from "../knowledge/use-pdf-reader";
import { useReaderHighlights } from "../knowledge/use-reader-highlights";
import type { RecentPaper } from "./literature-storage";
import { TranslationPopover } from "./TranslationPopover";
import { useInlineTranslation } from "./use-inline-translation";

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
	jumpPageNonce?: { page: number; nonce: number } | null;
	onPageMeta: (page: number, numPages: number | null) => void;
	onHighlightsSync: (items: readonly ReaderHighlight[], removeFn: (id: string) => void) => void;
	onAutoNote: (payload: {
		sourceText: string;
		pageOrRange: string;
		mode: "translate" | "explain";
		result: LiteratureTranslateResult;
	}) => void;
	onSaveMemory: (text: string, pageOrRange: string, translation?: string) => void;
	onAskDragonfly: (selection: { text: string; pageOrRange: string }) => void;
}

function useAutoTranslateSelection(
	autoTranslate: boolean,
	selection: ReturnType<typeof useReaderHighlights>["selection"],
	translate: ReturnType<typeof useInlineTranslation>["translate"],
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
	const { paper, autoTranslate, jumpPageNonce, onPageMeta, onHighlightsSync } = props;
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
	const translation = useInlineTranslation({ title: paper.title, onResult: props.onAutoNote });
	useAutoTranslateSelection(autoTranslate, hl.selection, translation.translate);
	useEffect(() => {
		void paper.path;
		void st.page;
		translation.close();
	}, [paper.path, st.page, translation.close]);
	useEffect(() => onPageMeta(st.page, st.pdf?.numPages ?? null), [onPageMeta, st.page, st.pdf?.numPages]);
	useEffect(() => {
		if (!jumpPageNonce) return;
		const max = st.pdf?.numPages ?? jumpPageNonce.page;
		st.setPage(Math.min(Math.max(1, jumpPageNonce.page), Math.max(1, max)));
	}, [jumpPageNonce, st.pdf?.numPages, st.setPage]);
	useEffect(
		() => onHighlightsSync(hl.highlights, hl.removeHighlight),
		[hl.highlights, hl.removeHighlight, onHighlightsSync],
	);
	return { stageRef, canvasRef, st, hl, translation };
}

function PdfLiteratureCanvas(props: SharedCanvasCallbacks) {
	const t = useT();
	const unavailable = t("memoryPage.v2.reader.pdfUnavailable");
	const { stageRef, canvasRef, st, hl, translation } = usePdfCanvasState(props, unavailable);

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
				translation={translation}
				onSaveSelectionMemory={(text, loc) => props.onSaveMemory(text, loc)}
				onSaveTranslatedMemory={({ sourceText, pageOrRange, result }) =>
					props.onSaveMemory(sourceText, pageOrRange, result.translation)
				}
				onAskDragonfly={props.onAskDragonfly}
			/>
		</div>
	);
}

function MdLiteratureCanvas(props: SharedCanvasCallbacks) {
	const { paper, autoTranslate, onPageMeta, onHighlightsSync, onSaveMemory, onAskDragonfly } = props;
	const t = useT();
	const containerRef = useRef<HTMLDivElement>(null);
	const { content, error } = useMarkdownContent(paper, onPageMeta, t("literature.mdUnavailable"));
	const hl = useReaderHighlights(`lit:${paper.path}`, containerRef, "MD", content?.length ?? 0);
	const translation = useInlineTranslation({ title: paper.title, onResult: props.onAutoNote });

	useAutoTranslateSelection(autoTranslate, hl.selection, translation.translate);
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
				onTranslate={(sel, mode) => translation.translate(sel, mode)}
				onSaveMemory={(text, loc) => onSaveMemory(text, loc)}
				onAskDragonfly={onAskDragonfly}
			/>
			<TranslationPopover
				state={translation.active}
				onClose={translation.close}
				onRetry={translation.retry}
				onSaveMemory={({ sourceText, pageOrRange, result }) =>
					onSaveMemory(sourceText, pageOrRange, result.translation)
				}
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
