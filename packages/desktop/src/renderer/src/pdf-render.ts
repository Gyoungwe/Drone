import { GlobalWorkerOptions, getDocument } from "pdfjs-dist";
import PdfWorker from "pdfjs-dist/build/pdf.worker.mjs?worker";

interface PdfRenderJob {
	readonly jobId: string;
	readonly bytes: Uint8Array;
	readonly pages: readonly number[];
	readonly dpi: number;
	readonly maxEdgePx: number;
	readonly format: "jpeg" | "png";
	readonly quality: number;
}

interface RenderedPage {
	readonly page: number;
	readonly mimeType: "image/jpeg" | "image/png";
	readonly data: string;
	readonly width: number;
	readonly height: number;
	readonly bytes: number;
}

interface PdfRenderBridgeApi {
	onJob(handler: (job: unknown) => void): void;
	sendResult(result: unknown): void;
	signalReady(): void;
}

const workerState: { port: Worker | null } = { port: null };

function ensureWorker(): void {
	if (workerState.port || typeof Worker === "undefined") return;
	workerState.port = new PdfWorker();
	GlobalWorkerOptions.workerPort = workerState.port;
}

function estimateBase64Bytes(base64: string): number {
	const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

async function renderJob(job: PdfRenderJob): Promise<{
	jobId: string;
	ok: true;
	totalPages: number;
	pages: RenderedPage[];
}> {
	ensureWorker();
	const loadingTask = getDocument({ data: job.bytes });
	const pdf = await loadingTask.promise;
	try {
		const totalPages = pdf.numPages;
		const rendered: RenderedPage[] = [];
		const mimeType: "image/jpeg" | "image/png" = job.format === "png" ? "image/png" : "image/jpeg";
		for (const pageNum of job.pages) {
			if (pageNum < 1 || pageNum > totalPages) {
				throw new Error(`Page ${pageNum} out of range (1..${totalPages})`);
			}
			const pdfPage = await pdf.getPage(pageNum);
			const canvas = document.createElement("canvas");
			try {
				const base = pdfPage.getViewport({ scale: 1 });
				const dpiScale = job.dpi / 72;
				const longestBase = Math.max(base.width, base.height, 1);
				const scale = Math.max(0.1, Math.min(dpiScale, job.maxEdgePx / longestBase));
				const viewport = pdfPage.getViewport({ scale });
				canvas.width = Math.max(1, Math.round(viewport.width));
				canvas.height = Math.max(1, Math.round(viewport.height));
				const ctx = canvas.getContext("2d");
				if (!ctx) throw new Error("Canvas 2D context is unavailable");
				ctx.fillStyle = "#ffffff";
				ctx.fillRect(0, 0, canvas.width, canvas.height);
				await pdfPage.render({ canvas, canvasContext: ctx, viewport }).promise;
				const dataUrl =
					job.format === "png" ? canvas.toDataURL("image/png") : canvas.toDataURL("image/jpeg", job.quality);
				const comma = dataUrl.indexOf(",");
				const data = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
				rendered.push({
					page: pageNum,
					mimeType,
					data,
					width: canvas.width,
					height: canvas.height,
					bytes: estimateBase64Bytes(data),
				});
			} finally {
				canvas.width = 0;
				canvas.height = 0;
				pdfPage.cleanup();
			}
		}
		return { jobId: job.jobId, ok: true, totalPages, pages: rendered };
	} finally {
		await pdf.cleanup().catch(() => undefined);
		await loadingTask.destroy().catch(() => undefined);
	}
}

const bridge = (window as Window & { dronePdfRender?: PdfRenderBridgeApi }).dronePdfRender;
if (bridge) {
	bridge.onJob((raw) => {
		const job = raw as PdfRenderJob;
		void renderJob(job)
			.then((res) => bridge.sendResult(res))
			.catch((error: unknown) => {
				bridge.sendResult({
					jobId: job.jobId,
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			});
	});
	bridge.signalReady();
}
