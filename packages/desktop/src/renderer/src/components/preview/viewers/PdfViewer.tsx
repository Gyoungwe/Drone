import type { PDFDocumentProxy } from "pdfjs-dist";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../../i18n";
import { loadPdfDocumentFromData, useGhostFreePdfPageRender } from "../../../lib/pdf-engine";
import type { PreviewRendererProps } from "../preview-registry";
import "../../diff/resource-reader.css";

/** Render local PDF bytes directly with PDF.js instead of a Chromium PDF iframe. */
export function PdfViewer({ src, initialPage }: PreviewRendererProps) {
	const t = useT();
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
	const [page, setPage] = useState(1);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [pageNotice, setPageNotice] = useState<string | null>(null);

	useEffect(() => {
		if (!src) {
			setPdf(null);
			setLoading(false);
			setError(null);
			return;
		}
		let cancelled = false;
		let loadingTask: ReturnType<typeof loadPdfDocumentFromData> | null = null;
		setPdf(null);
		setPage(1);
		setPageNotice(null);
		setLoading(true);
		setError(null);
		try {
			loadingTask = loadPdfDocumentFromData(src, true);
			void loadingTask.promise
				.then((document) => {
					if (cancelled) {
						void document.cleanup().catch(() => undefined);
						return;
					}
					setPdf(document);
					const requested = initialPage ?? 1;
					if (requested > document.numPages) {
						setPage(1);
						setPageNotice(t("resource.viewer.pdfPageOutOfRange"));
					} else {
						setPage(Math.max(1, requested));
					}
					setLoading(false);
				})
				.catch((reason: unknown) => {
					if (!cancelled) {
						setLoading(false);
						setError(reason instanceof Error ? reason.message : String(reason));
					}
				});
		} catch (reason) {
			setLoading(false);
			setError(reason instanceof Error ? reason.message : String(reason));
		}
		return () => {
			cancelled = true;
			if (loadingTask) void loadingTask.destroy().catch(() => undefined);
		};
	}, [src, initialPage, t]);

	const { rendering } = useGhostFreePdfPageRender({
		pdf,
		page,
		scale: 1,
		fitWidth: false,
		canvasRef,
		initialExtra: undefined,
		heightStyle: "auto",
		onError: setError,
	});

	if (!src) return <div className="resource-empty">{t("resource.viewer.mediaTooLarge")}</div>;
	if (loading)
		return (
			<div className="resource-empty" role="status">
				{t("resource.loading")}
			</div>
		);
	if (error || !pdf)
		return (
			<div className="resource-empty" role="alert">
				<div>{t("resource.previewFailed")}</div>
				{error && <div className="resource-error">{error}</div>}
			</div>
		);
	return (
		<div className="pdf-viewer" data-preview-kind="pdf">
			{pageNotice && (
				<p className="resource-notice" role="status">
					{pageNotice}
				</p>
			)}
			<div className="pdf-viewer-toolbar" role="toolbar" aria-label="PDF">
				<button
					type="button"
					disabled={page <= 1}
					onClick={() => setPage((current) => Math.max(1, current - 1))}
				>
					{t("resource.viewer.prevPage")}
				</button>
				<span aria-live="polite">{t("resource.viewer.pdfPage", { page, pages: pdf.numPages })}</span>
				<button
					type="button"
					disabled={page >= pdf.numPages}
					onClick={() => setPage((current) => Math.min(pdf.numPages, current + 1))}
				>
					{t("resource.viewer.nextPage")}
				</button>
				{rendering && <span role="status">{t("resource.loading")}</span>}
			</div>
			<div className="pdf-page">
				<canvas ref={canvasRef} aria-label={t("resource.viewer.pdfPage", { page, pages: pdf.numPages })} />
			</div>
		</div>
	);
}
