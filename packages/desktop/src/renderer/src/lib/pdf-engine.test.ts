// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { createElement, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	workerCtorCalls: 0,
	getDocument: vi.fn(),
	globalWorkerOptions: { workerPort: null as Worker | null },
}));

vi.mock("pdfjs-dist", () => ({
	GlobalWorkerOptions: mocks.globalWorkerOptions,
	getDocument: mocks.getDocument,
}));

vi.mock("pdfjs-dist/build/pdf.worker.mjs?worker", () => ({
	default: class MockPdfWorker {
		constructor() {
			mocks.workerCtorCalls += 1;
		}
	},
}));

import {
	decodePdfData,
	ensurePdfWorker,
	normalizePdfPage,
	renderPdfPageGhostFree,
	useGhostFreePdfPageRender,
	usePdfFileDocument,
} from "./pdf-engine";

beforeEach(() => {
	mocks.getDocument.mockReset();
});

afterEach(() => {
	cleanup();
	Reflect.deleteProperty(window, "pi");
});

function createGhostFreeTestFixture(events: string[]) {
	let resolvePrev!: () => void;
	const prevPromise = new Promise<void>((resolve) => {
		resolvePrev = resolve;
	});
	const prevTask = {
		cancel: vi.fn(() => {
			events.push("prev.cancel");
			resolvePrev();
		}),
		promise: prevPromise.then(() => {
			events.push("prev.settled");
		}),
	} as unknown as RenderTask;

	const ctx = {
		setTransform: vi.fn(),
		clearRect: vi.fn(() => events.push("canvas.clear")),
	} as unknown as CanvasRenderingContext2D;
	const canvas = document.createElement("canvas");
	vi.spyOn(canvas, "getContext").mockReturnValue(ctx);

	const pageCleanup = vi.fn();
	const pdf = {
		numPages: 5,
		getPage: vi.fn(async (n: number) => {
			events.push(`getPage:${n}`);
			return {
				getViewport: () => ({ width: 400, height: 600, scale: 1, transform: [1, 0, 0, 1, 0, 0] }),
				render: vi.fn(() => {
					events.push("next.render.start");
					return {
						cancel: vi.fn(),
						promise: Promise.resolve().then(() => {
							events.push("next.render.done");
						}),
					} as unknown as RenderTask;
				}),
				cleanup: () => {
					events.push("page.cleanup");
					pageCleanup();
				},
			};
		}),
	} as unknown as PDFDocumentProxy;

	return { prevTask, canvas, pdf, pageCleanup };
}

describe("pdf-engine", () => {
	it("initializes PDF.js worker as a singleton", () => {
		const originalWorker = globalThis.Worker;
		vi.stubGlobal("Worker", class {});
		try {
			ensurePdfWorker();
			ensurePdfWorker();
			expect(mocks.workerCtorCalls).toBe(1);
			expect(mocks.globalWorkerOptions.workerPort).not.toBeNull();
		} finally {
			vi.stubGlobal("Worker", originalWorker);
		}
	});

	it("decodes base64 PDF payloads with or without data URL prefix", () => {
		const raw = btoa("%PDF-1.7");
		expect(new TextDecoder().decode(decodePdfData(`data:application/pdf;base64,${raw}`, true))).toBe(
			"%PDF-1.7",
		);
		expect(new TextDecoder().decode(decodePdfData(raw, false))).toBe("%PDF-1.7");
		expect(() => decodePdfData(raw, true)).toThrow("Invalid PDF preview data");
		expect(normalizePdfPage(3.9)).toBe(3);
		expect(normalizePdfPage(0)).toBe(1);
	});

	it("cancels and awaits previous RenderTask before clearing and rendering the next page", async () => {
		const events: string[] = [];
		const { prevTask, canvas, pdf, pageCleanup } = createGhostFreeTestFixture(events);
		const activeTaskRef = { current: prevTask as RenderTask | null };
		const res = await renderPdfPageGhostFree({
			pdf,
			safePage: 2,
			scale: 1,
			fitWidth: false,
			canvas,
			activeTaskRef,
			isStale: () => false,
		});

		expect(res).toEqual({ width: 400, height: 600, extra: undefined });
		expect(prevTask.cancel).toHaveBeenCalledTimes(1);
		expect(pageCleanup).toHaveBeenCalledTimes(1);
		expect(events).toEqual([
			"prev.cancel",
			"prev.settled",
			"getPage:2",
			"canvas.clear",
			"next.render.start",
			"next.render.done",
			"page.cleanup",
		]);
		expect(activeTaskRef.current).toBeNull();
	});

	it("calls pdfPage.cleanup() even when render becomes stale immediately after getPage", async () => {
		const events: string[] = [];
		const { canvas, pdf, pageCleanup } = createGhostFreeTestFixture(events);
		let calls = 0;
		const res = await renderPdfPageGhostFree({
			pdf,
			safePage: 1,
			scale: 1,
			fitWidth: false,
			canvas,
			activeTaskRef: { current: null },
			isStale: () => {
				calls += 1;
				return calls > 1;
			},
		});
		expect(res).toBeNull();
		expect(pageCleanup).toHaveBeenCalledTimes(1);
	});
});

describe("pdf-engine lifecycle hooks", () => {
	it("cleans up loaded PDFDocumentProxy and destroys loadingTask on unmount", async () => {
		const docCleanup = vi.fn(async () => undefined);
		const taskDestroy = vi.fn(async () => undefined);
		const fakeDoc = { numPages: 2, cleanup: docCleanup } as unknown as PDFDocumentProxy;
		mocks.getDocument.mockReturnValue({
			promise: Promise.resolve(fakeDoc),
			destroy: taskDestroy,
		});
		Reflect.set(window, "pi", {
			previewFile: vi.fn(async () => ({ data: btoa("%PDF-1.7") })),
		});

		const { getByTestId, unmount } = render(createElement(PdfDocProbe));
		await waitFor(() => expect(getByTestId("probe").textContent).toBe("pages:2"));
		unmount();
		expect(docCleanup).toHaveBeenCalledTimes(1);
		expect(taskDestroy).toHaveBeenCalledTimes(1);
	});
});

function PdfDocProbe() {
	const { pdf, loading } = usePdfFileDocument("/tmp/a.pdf", undefined, "unavailable");
	const text = loading ? "loading" : pdf ? `pages:${pdf.numPages}` : "none";
	return createElement("div", { "data-testid": "probe" }, text);
}

function GhostFreePdfViewer({ doc }: { doc: PDFDocumentProxy | null }) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const { rendering } = useGhostFreePdfPageRender({
		pdf: doc,
		page: 1,
		scale: 1,
		fitWidth: false,
		canvasRef,
		initialExtra: undefined,
		onError: vi.fn(),
	});
	return createElement(
		"div",
		null,
		createElement("span", { "data-testid": "state" }, rendering ? "rendering" : "idle"),
		createElement("canvas", { ref: canvasRef }),
	);
}

function createPendingRenderPdf() {
	let resolveRender!: () => void;
	const cancel = vi.fn(() => resolveRender());
	const pdf = {
		numPages: 1,
		getPage: vi.fn(async () => ({
			getViewport: () => ({ width: 200, height: 300, scale: 1, transform: [1, 0, 0, 1, 0, 0] }),
			render: vi.fn(() => ({
				cancel,
				promise: new Promise<void>((r) => {
					resolveRender = r;
				}),
			})),
			cleanup: vi.fn(),
		})),
	} as unknown as PDFDocumentProxy;
	return { pdf, cancel };
}

describe("pdf-engine ghost-free render hook", () => {
	it("resets rendering flag when pdf becomes null mid-flight", async () => {
		const { pdf, cancel } = createPendingRenderPdf();
		const ctx = { setTransform: vi.fn(), clearRect: vi.fn() } as unknown as CanvasRenderingContext2D;
		const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx);
		try {
			const { getByTestId, rerender } = render(createElement(GhostFreePdfViewer, { doc: pdf }));
			await waitFor(() => expect(getByTestId("state").textContent).toBe("rendering"));
			rerender(createElement(GhostFreePdfViewer, { doc: null }));
			await waitFor(() => expect(getByTestId("state").textContent).toBe("idle"));
			expect(cancel).toHaveBeenCalled();
		} finally {
			getContextSpy.mockRestore();
		}
	});
});
