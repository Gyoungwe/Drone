import type { PdfPageRenderParams } from "@drone/backend";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createElectronPdfPageRenderer,
	type HiddenRenderWindowLike,
	type IpcMainLike,
	PDF_RENDER_IDLE_TIMEOUT_MS,
	PDF_RENDER_JOB_CHANNEL,
	PDF_RENDER_READY_CHANNEL,
	PDF_RENDER_RESULT_CHANNEL,
} from "./pdf-page-renderer";

vi.mock("electron", () => ({
	BrowserWindow: vi.fn(),
	ipcMain: { on: vi.fn(), removeListener: vi.fn() },
}));

function createFakeIpc() {
	const listeners = new Map<string, Set<(event: { sender: { id: number } }, payload?: unknown) => void>>();
	const ipc: IpcMainLike = {
		on(channel, listener) {
			const set = listeners.get(channel) ?? new Set();
			set.add(listener);
			listeners.set(channel, set);
		},
		removeListener(channel, listener) {
			listeners.get(channel)?.delete(listener);
		},
	};
	const emit = (channel: string, senderId: number, payload?: unknown) => {
		for (const listener of listeners.get(channel) ?? []) listener({ sender: { id: senderId } }, payload);
	};
	const listenerCount = (channel: string) => listeners.get(channel)?.size ?? 0;
	return { ipc, emit, listenerCount };
}

interface FakeWindowRecord {
	readonly id: number;
	readonly options: Electron.BrowserWindowConstructorOptions;
	readonly win: HiddenRenderWindowLike;
	readonly sentJobs: Array<{ channel: string; payload: unknown }>;
	readonly destroySpy: ReturnType<typeof vi.fn>;
	windowOpenResult?: { action: string };
}

function createFakeWindowFactory(
	ipc: ReturnType<typeof createFakeIpc>,
	autoRespond: (winId: number, job: { jobId: string; pages: readonly number[] }) => void,
) {
	let nextId = 100;
	const created: FakeWindowRecord[] = [];
	const createWindow = vi.fn((options: Electron.BrowserWindowConstructorOptions): HiddenRenderWindowLike => {
		const id = ++nextId;
		let destroyed = false;
		const sentJobs: Array<{ channel: string; payload: unknown }> = [];
		const destroySpy = vi.fn(() => {
			destroyed = true;
		});
		const record: FakeWindowRecord = {
			id,
			options,
			sentJobs,
			destroySpy,
			win: {
				webContents: {
					id,
					send(channel: string, payload: unknown) {
						sentJobs.push({ channel, payload });
						if (channel === PDF_RENDER_JOB_CHANNEL) {
							autoRespond(id, payload as { jobId: string; pages: readonly number[] });
						}
					},
					on: vi.fn(),
					setWindowOpenHandler(handler) {
						record.windowOpenResult = handler();
					},
				},
				isDestroyed: () => destroyed,
				destroy: destroySpy,
				loadURL: vi.fn(async () => queueMicrotask(() => ipc.emit(PDF_RENDER_READY_CHANNEL, id))),
				loadFile: vi.fn(async () => queueMicrotask(() => ipc.emit(PDF_RENDER_READY_CHANNEL, id))),
				on: vi.fn(),
			},
		};
		created.push(record);
		return record.win;
	});
	return { createWindow, created };
}

const makeParams = (path: string, page = 1): PdfPageRenderParams => ({
	path,
	pages: [page],
	dpi: 150,
	maxEdgePx: 1568,
	format: "jpeg",
	quality: 0.85,
	timeoutMs: 25_000,
});

afterEach(() => {
	vi.useRealTimers();
});

describe("createElectronPdfPageRenderer security", () => {
	it("creates a hidden sandboxed BrowserWindow with strict security options", async () => {
		const fakeIpc = createFakeIpc();
		const { createWindow, created } = createFakeWindowFactory(fakeIpc, (winId, job) => {
			queueMicrotask(() =>
				fakeIpc.emit(PDF_RENDER_RESULT_CHANNEL, winId, {
					jobId: job.jobId,
					ok: true,
					totalPages: 5,
					pages: [{ page: 1, mimeType: "image/jpeg", data: "aW1n", width: 800, height: 1000, bytes: 3 }],
				}),
			);
		});
		const renderer = createElectronPdfPageRenderer({
			createWindow,
			ipc: fakeIpc.ipc,
			readPdfBytes: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]),
			rendererDevUrl: undefined,
		});

		const result = await renderer.renderPdfPages(makeParams("/workspace/demo.pdf"));
		expect(result.totalPages).toBe(5);
		expect(created).toHaveLength(1);
		expect(created[0]?.options.show).toBe(false);
		expect(created[0]?.options.webPreferences).toMatchObject({
			nodeIntegration: false,
			contextIsolation: true,
			sandbox: true,
		});
		expect(created[0]?.windowOpenResult).toEqual({ action: "deny" });
		renderer.dispose();
	});
});

describe("createElectronPdfPageRenderer serial queue", () => {
	it("serializes concurrent render jobs and reuses the same hidden window", async () => {
		const fakeIpc = createFakeIpc();
		const dispatched: Array<{ winId: number; jobId: string; page: number }> = [];
		const { createWindow, created } = createFakeWindowFactory(fakeIpc, (winId, job) => {
			dispatched.push({ winId, jobId: job.jobId, page: job.pages[0] ?? 1 });
		});
		const renderer = createElectronPdfPageRenderer({
			createWindow,
			ipc: fakeIpc.ipc,
			readPdfBytes: async () => new Uint8Array([1, 2, 3]),
			rendererDevUrl: undefined,
		});

		const first = renderer.renderPdfPages(makeParams("/workspace/a.pdf", 1));
		const second = renderer.renderPdfPages(makeParams("/workspace/b.pdf", 2));
		await vi.waitFor(() => expect(dispatched).toHaveLength(1));
		expect(dispatched[0]?.page).toBe(1);

		fakeIpc.emit(PDF_RENDER_RESULT_CHANNEL, dispatched[0]?.winId ?? 0, {
			jobId: dispatched[0]?.jobId,
			ok: true,
			totalPages: 4,
			pages: [{ page: 1, mimeType: "image/jpeg", data: "YQ==", width: 100, height: 100, bytes: 1 }],
		});
		await expect(first).resolves.toMatchObject({ totalPages: 4 });

		await vi.waitFor(() => expect(dispatched).toHaveLength(2));
		expect(dispatched[1]?.page).toBe(2);
		expect(created).toHaveLength(1);

		fakeIpc.emit(PDF_RENDER_RESULT_CHANNEL, dispatched[1]?.winId ?? 0, {
			jobId: dispatched[1]?.jobId,
			ok: true,
			totalPages: 6,
			pages: [{ page: 2, mimeType: "image/jpeg", data: "Yg==", width: 100, height: 100, bytes: 1 }],
		});
		await expect(second).resolves.toMatchObject({ totalPages: 6 });
		renderer.dispose();
	});
});

describe("createElectronPdfPageRenderer idle & dispose", () => {
	it("auto-destroys the hidden window after 30s idle and recreates lazily on next render", async () => {
		vi.useFakeTimers();
		const fakeIpc = createFakeIpc();
		const { createWindow, created } = createFakeWindowFactory(fakeIpc, (winId, job) => {
			queueMicrotask(() =>
				fakeIpc.emit(PDF_RENDER_RESULT_CHANNEL, winId, {
					jobId: job.jobId,
					ok: true,
					totalPages: 2,
					pages: [{ page: 1, mimeType: "image/jpeg", data: "YQ==", width: 200, height: 200, bytes: 1 }],
				}),
			);
		});
		const renderer = createElectronPdfPageRenderer({
			createWindow,
			ipc: fakeIpc.ipc,
			readPdfBytes: async () => new Uint8Array([1]),
			rendererDevUrl: undefined,
		});

		await renderer.renderPdfPages(makeParams("/workspace/a.pdf"));
		await vi.advanceTimersByTimeAsync(PDF_RENDER_IDLE_TIMEOUT_MS - 1);
		expect(created[0]?.destroySpy).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(created[0]?.destroySpy).toHaveBeenCalledOnce();

		await renderer.renderPdfPages(makeParams("/workspace/b.pdf"));
		expect(created).toHaveLength(2);
		renderer.dispose();
	});

	it("immediately destroys the window, rejects in-flight jobs, and removes IPC listeners on dispose()", async () => {
		const fakeIpc = createFakeIpc();
		const { createWindow, created } = createFakeWindowFactory(fakeIpc, () => undefined);
		const renderer = createElectronPdfPageRenderer({
			createWindow,
			ipc: fakeIpc.ipc,
			readPdfBytes: async () => new Uint8Array([1]),
			rendererDevUrl: undefined,
		});

		const pending = renderer.renderPdfPages(makeParams("/workspace/pending.pdf"));
		await vi.waitFor(() => expect(created[0]?.sentJobs).toHaveLength(1));

		renderer.dispose();
		await expect(pending).rejects.toThrow(/disposed/i);
		expect(created[0]?.destroySpy).toHaveBeenCalledOnce();
		expect(fakeIpc.listenerCount(PDF_RENDER_READY_CHANNEL)).toBe(0);
		expect(fakeIpc.listenerCount(PDF_RENDER_RESULT_CHANNEL)).toBe(0);
		await expect(renderer.renderPdfPages(makeParams("/workspace/after.pdf"))).rejects.toThrow(/disposed/i);
	});
});

function createTimeoutRecoveryFactory(ipc: ReturnType<typeof createFakeIpc>) {
	let attempt = 0;
	const created: FakeWindowRecord[] = [];
	const createWindow = vi.fn((options: Electron.BrowserWindowConstructorOptions): HiddenRenderWindowLike => {
		attempt += 1;
		const id = 200 + attempt;
		const shouldSignalReady = attempt !== 1;
		const shouldReply = attempt === 3;
		let destroyed = false;
		const destroySpy = vi.fn(() => {
			destroyed = true;
		});
		const sentJobs: Array<{ channel: string; payload: unknown }> = [];
		const record: FakeWindowRecord = {
			id,
			options,
			sentJobs,
			destroySpy,
			win: {
				webContents: {
					id,
					send(channel: string, payload: unknown) {
						sentJobs.push({ channel, payload });
						if (shouldReply && channel === PDF_RENDER_JOB_CHANNEL) {
							const job = payload as { jobId: string };
							queueMicrotask(() =>
								ipc.emit(PDF_RENDER_RESULT_CHANNEL, id, {
									jobId: job.jobId,
									ok: true,
									totalPages: 1,
									pages: [
										{ page: 1, mimeType: "image/jpeg", data: "YQ==", width: 100, height: 100, bytes: 1 },
									],
								}),
							);
						}
					},
					on: vi.fn(),
					setWindowOpenHandler: vi.fn(),
				},
				isDestroyed: () => destroyed,
				destroy: destroySpy,
				loadURL: vi.fn(async () => undefined),
				loadFile: vi.fn(async () => {
					if (shouldSignalReady) queueMicrotask(() => ipc.emit(PDF_RENDER_READY_CHANNEL, id));
				}),
				on: vi.fn(),
			},
		};
		created.push(record);
		return record.win;
	});
	return { createWindow, created };
}

describe("createElectronPdfPageRenderer timeout recovery", () => {
	it("recovers the serial queue and destroys the wedged window when ready or render times out", async () => {
		vi.useFakeTimers();
		const fakeIpc = createFakeIpc();
		const { createWindow, created } = createTimeoutRecoveryFactory(fakeIpc);
		const renderer = createElectronPdfPageRenderer({
			createWindow,
			ipc: fakeIpc.ipc,
			readPdfBytes: async () => new Uint8Array([1]),
			rendererDevUrl: undefined,
		});

		const stuckReady = renderer.renderPdfPages({ ...makeParams("/workspace/a.pdf"), timeoutMs: 2_000 });
		const stuckReadyAssertion = expect(stuckReady).rejects.toThrow(/timed out/i);
		await vi.advanceTimersByTimeAsync(2_001);
		await stuckReadyAssertion;
		expect(created[0]?.destroySpy).toHaveBeenCalledOnce();

		const stuckRender = renderer.renderPdfPages({ ...makeParams("/workspace/b.pdf"), timeoutMs: 2_000 });
		const stuckRenderAssertion = expect(stuckRender).rejects.toThrow(/timed out/i);
		await vi.advanceTimersByTimeAsync(2_001);
		await stuckRenderAssertion;
		expect(created[1]?.destroySpy).toHaveBeenCalledOnce();

		const recovered = await renderer.renderPdfPages({ ...makeParams("/workspace/c.pdf"), timeoutMs: 2_000 });
		expect(recovered.totalPages).toBe(1);
		expect(created).toHaveLength(3);
		expect(renderer.ownsWebContents(created[2]?.id ?? -1)).toBe(true);
		renderer.dispose();
		expect(renderer.ownsWebContents(created[2]?.id ?? -1)).toBe(false);
	});
});
