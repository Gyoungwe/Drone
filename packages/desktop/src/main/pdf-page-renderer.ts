import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	PdfPageRenderer,
	PdfPageRenderOutput,
	PdfPageRenderParams,
	RenderedPdfPageImage,
} from "@drone/backend";
import { BrowserWindow, ipcMain } from "electron";
import { markHelperWindow } from "./window";

export const PDF_RENDER_JOB_CHANNEL = "drone:pdf-render:job";
export const PDF_RENDER_RESULT_CHANNEL = "drone:pdf-render:result";
export const PDF_RENDER_READY_CHANNEL = "drone:pdf-render:ready";
export const PDF_RENDER_IDLE_TIMEOUT_MS = 30_000;

interface RenderWebContentsLike {
	readonly id: number;
	send(channel: string, ...args: unknown[]): void;
	on(
		event: "will-navigate" | "will-redirect" | "render-process-gone",
		listener: (event: { preventDefault(): void }) => void,
	): unknown;
	setWindowOpenHandler(handler: () => { action: "deny" }): void;
}

export interface HiddenRenderWindowLike {
	readonly webContents: RenderWebContentsLike;
	isDestroyed(): boolean;
	destroy(): void;
	loadURL(url: string): Promise<void>;
	loadFile(filePath: string): Promise<void>;
	on(event: "closed", listener: () => void): unknown;
}

export interface IpcMainLike {
	on(channel: string, listener: (event: { sender: { id: number } }, payload?: unknown) => void): unknown;
	removeListener(
		channel: string,
		listener: (event: { sender: { id: number } }, payload?: unknown) => void,
	): unknown;
}

export interface ElectronPdfPageRendererOptions {
	readonly createWindow?: (options: Electron.BrowserWindowConstructorOptions) => HiddenRenderWindowLike;
	readonly ipc?: IpcMainLike;
	readonly readPdfBytes?: (filePath: string) => Promise<Uint8Array>;
	readonly idleTimeoutMs?: number;
	readonly preloadPath?: string;
	readonly rendererHtmlPath?: string;
	readonly rendererDevUrl?: string | undefined;
}

interface RenderWorkerResult {
	readonly jobId?: string;
	readonly ok?: boolean;
	readonly totalPages?: number;
	readonly pages?: readonly RenderedPdfPageImage[];
	readonly error?: string;
}

interface InFlightJob {
	readonly jobId: string;
	readonly resolve: (output: PdfPageRenderOutput) => void;
	readonly reject: (error: Error) => void;
}

export interface ElectronPdfPageRendererHandle {
	readonly renderPdfPages: PdfPageRenderer;
	ownsWebContents(webContentsId: number): boolean;
	dispose(): void;
}

function buildWindowOptions(preloadPath: string): Electron.BrowserWindowConstructorOptions {
	return {
		width: 16,
		height: 16,
		show: false,
		skipTaskbar: true,
		webPreferences: {
			preload: preloadPath,
			nodeIntegration: false,
			contextIsolation: true,
			sandbox: true,
			backgroundThrottling: false,
		},
	};
}

function loadRenderPage(
	win: HiddenRenderWindowLike,
	rendererHtmlPath: string,
	rendererDevUrl: string | undefined,
): Promise<void> {
	if (rendererDevUrl) {
		const base = rendererDevUrl.endsWith("/") ? rendererDevUrl : `${rendererDevUrl}/`;
		return win.loadURL(new URL("pdf-render.html", base).toString());
	}
	return win.loadFile(rendererHtmlPath);
}

class ElectronPdfPageRenderer {
	private readonly createWindow: (
		options: Electron.BrowserWindowConstructorOptions,
	) => HiddenRenderWindowLike;
	private readonly ipc: IpcMainLike;
	private readonly readPdfBytes: (filePath: string) => Promise<Uint8Array>;
	private readonly idleTimeoutMs: number;
	private readonly preloadPath: string;
	private readonly rendererHtmlPath: string;
	private readonly rendererDevUrl: string | undefined;

	private win: HiddenRenderWindowLike | null = null;
	private readyPromise: Promise<HiddenRenderWindowLike> | null = null;
	private readyResolve: ((win: HiddenRenderWindowLike) => void) | null = null;
	private readyReject: ((error: Error) => void) | null = null;
	private inFlight: InFlightJob | null = null;
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private queue: Promise<unknown> = Promise.resolve();
	private pendingCount = 0;
	private disposed = false;
	private listenersAttached = false;

	constructor(options: ElectronPdfPageRendererOptions) {
		this.createWindow = options.createWindow ?? ((opts) => new BrowserWindow(opts));
		this.ipc = options.ipc ?? ipcMain;
		this.readPdfBytes = options.readPdfBytes ?? ((filePath: string) => readFile(filePath));
		this.idleTimeoutMs = options.idleTimeoutMs ?? PDF_RENDER_IDLE_TIMEOUT_MS;
		this.preloadPath = options.preloadPath ?? join(import.meta.dirname, "../preload/pdf-render.cjs");
		this.rendererHtmlPath =
			options.rendererHtmlPath ?? join(import.meta.dirname, "../renderer/pdf-render.html");
		this.rendererDevUrl =
			"rendererDevUrl" in options ? options.rendererDevUrl : process.env.ELECTRON_RENDERER_URL;
	}

	private readonly onReady = (event: { sender: { id: number } }): void => {
		if (!this.win || event.sender.id !== this.win.webContents.id) return;
		const resolveReady = this.readyResolve;
		this.readyResolve = null;
		this.readyReject = null;
		if (resolveReady) resolveReady(this.win);
	};

	private readonly onResult = (event: { sender: { id: number } }, rawPayload?: unknown): void => {
		if (!this.win || event.sender.id !== this.win.webContents.id) return;
		const job = this.inFlight;
		if (!job || !rawPayload || typeof rawPayload !== "object") return;
		const payload = rawPayload as RenderWorkerResult;
		if (payload.jobId !== job.jobId) return;
		this.inFlight = null;
		if (payload.ok && typeof payload.totalPages === "number" && Array.isArray(payload.pages)) {
			job.resolve({ totalPages: payload.totalPages, pages: payload.pages });
		} else {
			job.reject(new Error(payload.error || "PDF page render failed"));
		}
	};

	private clearIdleTimer(): void {
		if (this.idleTimer !== null) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
	}

	private resetWindowState(reason: string): void {
		this.clearIdleTimer();
		const win = this.win;
		this.win = null;
		this.readyPromise = null;
		const readyReject = this.readyReject;
		this.readyResolve = null;
		this.readyReject = null;
		if (readyReject) readyReject(new Error(reason));
		const job = this.inFlight;
		this.inFlight = null;
		if (job) job.reject(new Error(reason));
		if (win && !win.isDestroyed()) win.destroy();
	}

	private scheduleIdleDestroy(): void {
		this.clearIdleTimer();
		if (this.disposed || this.pendingCount > 0 || !this.win) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null;
			if (this.pendingCount === 0 && this.win) {
				this.resetWindowState("PDF render window closed after idle timeout");
			}
		}, this.idleTimeoutMs);
	}

	private attachIpc(): void {
		if (this.listenersAttached) return;
		this.ipc.on(PDF_RENDER_READY_CHANNEL, this.onReady);
		this.ipc.on(PDF_RENDER_RESULT_CHANNEL, this.onResult);
		this.listenersAttached = true;
	}

	private ensureWindow(): Promise<HiddenRenderWindowLike> {
		if (this.disposed) return Promise.reject(new Error("PDF page renderer has been disposed"));
		this.clearIdleTimer();
		if (this.win && !this.win.isDestroyed() && this.readyPromise) return this.readyPromise;
		this.attachIpc();
		const win = this.createWindow(buildWindowOptions(this.preloadPath));
		markHelperWindow(win);
		this.win = win;
		win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		const blockNav = (event: { preventDefault(): void }): void => event.preventDefault();
		win.webContents.on("will-navigate", blockNav);
		win.webContents.on("will-redirect", blockNav);
		win.webContents.on("render-process-gone", () => {
			if (this.win === win) this.resetWindowState("PDF render process exited unexpectedly");
		});
		win.on("closed", () => {
			if (this.win === win) this.resetWindowState("PDF render window closed unexpectedly");
		});
		this.readyPromise = new Promise<HiddenRenderWindowLike>((resolve, reject) => {
			this.readyResolve = resolve;
			this.readyReject = reject;
		});
		void loadRenderPage(win, this.rendererHtmlPath, this.rendererDevUrl).catch((error: unknown) => {
			if (this.win === win) {
				this.resetWindowState(error instanceof Error ? error.message : String(error));
			}
		});
		return this.readyPromise;
	}

	private async waitForReady(timeoutMs: number): Promise<HiddenRenderWindowLike> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				const reason = `PDF render window failed to become ready within ${timeoutMs}ms (timed out)`;
				this.resetWindowState(reason);
				reject(new Error(reason));
			}, timeoutMs);
		});
		try {
			return await Promise.race([this.ensureWindow(), timeout]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	private async executeOne(params: PdfPageRenderParams): Promise<PdfPageRenderOutput> {
		const deadlineAt = Date.now() + params.timeoutMs;
		const bytes = await this.readPdfBytes(params.path);
		const readyBudget = Math.max(1, deadlineAt - Date.now());
		const win = await this.waitForReady(readyBudget);
		if (win.isDestroyed() || this.win !== win) {
			throw new Error("PDF render window closed before job dispatch");
		}
		const remainingMs = Math.max(1, deadlineAt - Date.now());
		const jobId = randomUUID();
		return await new Promise<PdfPageRenderOutput>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.inFlight?.jobId === jobId) {
					this.resetWindowState(`PDF page render timed out after ${params.timeoutMs}ms`);
				}
			}, remainingMs);
			this.inFlight = {
				jobId,
				resolve: (output) => {
					clearTimeout(timer);
					resolve(output);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			};
			win.webContents.send(PDF_RENDER_JOB_CHANNEL, {
				jobId,
				bytes,
				pages: params.pages,
				dpi: params.dpi,
				maxEdgePx: params.maxEdgePx,
				format: params.format,
				quality: params.quality,
			});
		});
	}

	ownsWebContents(webContentsId: number): boolean {
		return Boolean(this.win && !this.win.isDestroyed() && this.win.webContents.id === webContentsId);
	}

	readonly renderPdfPages: PdfPageRenderer = (params) => {
		if (this.disposed) return Promise.reject(new Error("PDF page renderer has been disposed"));
		this.pendingCount += 1;
		this.clearIdleTimer();
		const run = this.queue
			.catch(() => undefined)
			.then(() => this.executeOne(params))
			.finally(() => {
				this.pendingCount = Math.max(0, this.pendingCount - 1);
				if (this.pendingCount === 0) this.scheduleIdleDestroy();
			});
		this.queue = run.catch(() => undefined);
		return run;
	};

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.resetWindowState("PDF page renderer disposed");
		if (this.listenersAttached) {
			this.ipc.removeListener(PDF_RENDER_READY_CHANNEL, this.onReady);
			this.ipc.removeListener(PDF_RENDER_RESULT_CHANNEL, this.onResult);
			this.listenersAttached = false;
		}
	}
}

/**
 * Zero-bloat Electron PDF page renderer reusing the desktop app's bundled `pdfjs-dist` + Chromium `<canvas>`.
 * Lazily spawns a single sandboxed hidden window, serializes render jobs, and auto-destroys after 30s idle.
 */
export function createElectronPdfPageRenderer(
	options: ElectronPdfPageRendererOptions = {},
): ElectronPdfPageRendererHandle {
	const renderer = new ElectronPdfPageRenderer(options);
	return {
		renderPdfPages: renderer.renderPdfPages,
		ownsWebContents: (webContentsId: number) => renderer.ownsWebContents(webContentsId),
		dispose: () => renderer.dispose(),
	};
}
