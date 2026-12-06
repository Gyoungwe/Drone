// @vitest-environment jsdom
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

import { decodePdfData, ensurePdfWorker, normalizePdfPage, renderPdfPageGhostFree } from "./pdf-engine";

beforeEach(() => {
	mocks.getDocument.mockReset();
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
			};
		}),
	} as unknown as PDFDocumentProxy;

	return { prevTask, canvas, pdf };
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
		const { prevTask, canvas, pdf } = createGhostFreeTestFixture(events);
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
		expect(events).toEqual([
			"prev.cancel",
			"prev.settled",
			"getPage:2",
			"canvas.clear",
			"next.render.start",
			"next.render.done",
		]);
		expect(activeTaskRef.current).toBeNull();
	});
});
