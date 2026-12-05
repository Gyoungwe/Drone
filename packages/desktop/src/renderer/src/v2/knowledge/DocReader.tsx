import { type CSSProperties, useEffect, useState } from "react";
import { useT } from "../../i18n";
import { TranslationModelChip } from "../literature/TranslationModelChip";
import { TrashButton } from "./KnParts";
import { PdfNoteReader } from "./PdfNoteReader";
import { AnnDataBody, CsvBody, SectionList } from "./ReaderSections";
import type { KbDocument, ReaderSection } from "./types";
import type { KnView } from "./use-kn-view";

/** 原知识阅读器（只读溯源）：顶栏（返回 / 类型 / MD-PDF 切换 / 缩放 / 高亮 / 删除）+ 真渲染正文。 */

const MD_ZOOM_MIN = 75;
const MD_ZOOM_MAX = 150;
const MD_ZOOM_STEP = 15;

function MdZoomControls({ view }: { view: KnView }) {
	const t = useT();
	const { nav, patch } = view;
	const zoom = nav.readerZoom;
	return (
		<>
			<button
				type="button"
				className="v2-cap-btn is-small"
				aria-pressed={nav.highlight}
				onClick={() => patch((n) => ({ highlight: !n.highlight }))}
			>
				{t(nav.highlight ? "memoryPage.v2.reader.highlightOn" : "memoryPage.v2.reader.highlightOff")}
			</button>
			<div className="v2-kn-md-zoom">
				<button
					type="button"
					className="v2-cap-btn is-small"
					aria-label={t("memoryPage.v2.wiki.zoomOut")}
					disabled={zoom <= MD_ZOOM_MIN}
					onClick={() => patch({ readerZoom: Math.max(MD_ZOOM_MIN, zoom - MD_ZOOM_STEP) })}
				>
					−
				</button>
				<button
					type="button"
					className="v2-cap-btn is-small v2-kn-mono"
					title={t("memoryPage.v2.reader.zoomReset")}
					onClick={() => patch({ readerZoom: 100 })}
				>
					{zoom}%
				</button>
				<button
					type="button"
					className="v2-cap-btn is-small"
					aria-label={t("memoryPage.v2.wiki.zoomIn")}
					disabled={zoom >= MD_ZOOM_MAX}
					onClick={() => patch({ readerZoom: Math.min(MD_ZOOM_MAX, zoom + MD_ZOOM_STEP) })}
				>
					+
				</button>
			</div>
		</>
	);
}

function ReaderTopbar({
	view,
	doc,
	mode,
	hasPdf,
	pdfTarget,
	onMode,
}: {
	view: KnView;
	doc: KbDocument;
	mode: "md" | "pdf";
	hasPdf: boolean;
	pdfTarget: string | undefined;
	onMode: (next: "md" | "pdf") => void;
}) {
	const t = useT();
	const { patch } = view;
	const vaultReady = view.vault.kind === "ready";
	const externalTarget = mode === "pdf" && pdfTarget ? pdfTarget : doc.id;
	const useDefaultApp = mode === "pdf" || doc.ext === "PDF";
	return (
		<div className="v2-kn-reader-bar" role="toolbar" aria-label={t("memoryPage.v2.reader.toolbarLabel")}>
			<div className="v2-kn-row">
				<button type="button" className="v2-cap-btn is-small" onClick={() => patch({ readingDocId: null })}>
					{t("memoryPage.v2.reader.back")}
				</button>
				<span className="v2-kn-ext">{doc.ext}</span>
				<span className="v2-kn-dim">{t("memoryPage.v2.reader.mode")}</span>
			</div>
			<div className="v2-kn-row">
				{hasPdf && doc.ext !== "PDF" && (
					<div className="v2-kn-pills is-small">
						<button
							type="button"
							aria-pressed={mode === "md"}
							className={mode === "md" ? "is-on" : ""}
							onClick={() => onMode("md")}
						>
							MD
						</button>
						<button
							type="button"
							aria-pressed={mode === "pdf"}
							className={mode === "pdf" ? "is-on" : ""}
							onClick={() => onMode("pdf")}
						>
							PDF
						</button>
					</div>
				)}
				{mode === "md" && <MdZoomControls view={view} />}
				<TranslationModelChip />
				<button
					type="button"
					className="v2-cap-btn is-small"
					disabled={!vaultReady}
					title={
						vaultReady
							? t(
									useDefaultApp
										? "memoryPage.v2.reader.openDefaultHint"
										: "memoryPage.v2.reader.openExternalHint",
								)
							: t("memoryPage.v2.reader.openExternalUnbound")
					}
					data-testid="kn-open-external"
					onClick={() =>
						void view.actions.openInExternalEditor(externalTarget, { openDefault: useDefaultApp })
					}
				>
					{t("memoryPage.v2.reader.openExternal")}
				</button>
				<button
					type="button"
					className="v2-cap-btn is-primary is-small is-pill"
					onClick={() => void view.actions.antExtract(doc)}
				>
					{t("memoryPage.v2.reader.extract")}
				</button>
				<TrashButton
					label={t("memoryPage.v2.delete.button")}
					title={
						vaultReady ? t("memoryPage.v2.delete.trashDocHint") : t("memoryPage.v2.delete.unboundReason")
					}
					disabled={!vaultReady}
					compact
					onClick={() => void view.actions.deleteVaultFile(doc.id, doc.title)}
				/>
			</div>
		</div>
	);
}

function ReaderHeader({ doc }: { doc: KbDocument }) {
	const t = useT();
	return (
		<header className="v2-kn-reader-header">
			<h2>{doc.title}</h2>
			<div className="v2-kn-reader-meta">
				<span>{doc.meta}</span>
				<span>·</span>
				<span>{t("memoryPage.v2.reader.linkedWiki", { count: doc.wikiIds.length })}</span>
				<span>·</span>
				<span>{t("memoryPage.v2.reader.memories", { count: doc.memoryIds.length })}</span>
			</div>
		</header>
	);
}

function ReaderBody({
	view,
	doc,
	mode,
	pdfTarget,
	onOpenPdf,
}: {
	view: KnView;
	doc: KbDocument;
	mode: "md" | "pdf";
	pdfTarget: string | undefined;
	onOpenPdf: (path: string) => void;
}) {
	const t = useT();
	if (mode === "pdf" && pdfTarget) return <PdfNoteReader view={view} doc={doc} pdfPath={pdfTarget} />;
	if (doc.ext === "CSV" && doc.csvColumns && doc.csvRows) return <CsvBody view={view} doc={doc} />;
	if (doc.ext === "H5AD" && doc.anndata) return <AnnDataBody view={view} doc={doc} ann={doc.anndata} />;
	if (doc.ext === "CSV" || doc.ext === "H5AD") return null;
	const fallback: ReaderSection[] = [
		{
			page: t("memoryPage.v2.reader.excerptPage"),
			heading: t("memoryPage.v2.reader.excerptHeading"),
			cited: true,
			text: doc.excerpt,
		},
	];
	return (
		<SectionList view={view} doc={doc} sections={doc.readerSections ?? fallback} onOpenPdf={onOpenPdf} />
	);
}

export function DocReader({ view, doc }: { view: KnView; doc: KbDocument }) {
	const [mode, setMode] = useState<"md" | "pdf">(() => (doc.ext === "PDF" ? "pdf" : "md"));
	const [overridePdf, setOverridePdf] = useState<string | null>(null);
	useEffect(() => {
		void doc.id;
		setMode(doc.ext === "PDF" ? "pdf" : "md");
		setOverridePdf(null);
	}, [doc.id, doc.ext]);
	const pdfTarget = overridePdf ?? doc.pdfPath ?? (doc.ext === "PDF" ? doc.id : undefined);
	const articleStyle = { "--reader-scale": String(view.nav.readerZoom / 100) } as CSSProperties;
	return (
		<div className="v2-kn-reader" data-testid="kn-reader">
			<ReaderTopbar
				view={view}
				doc={doc}
				mode={mode}
				hasPdf={Boolean(pdfTarget)}
				pdfTarget={pdfTarget}
				onMode={setMode}
			/>
			<article className="v2-kn-article" style={articleStyle}>
				<ReaderHeader doc={doc} />
				<ReaderBody
					view={view}
					doc={doc}
					mode={mode}
					pdfTarget={pdfTarget}
					onOpenPdf={(path) => {
						setOverridePdf(path);
						setMode("pdf");
					}}
				/>
			</article>
		</div>
	);
}
