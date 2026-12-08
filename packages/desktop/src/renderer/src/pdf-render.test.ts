// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	getDocument: vi.fn(),
	globalWorkerOptions: { workerPort: null as Worker | null },
}));

vi.mock("pdfjs-dist", () => ({
	GlobalWorkerOptions: mocks.globalWorkerOptions,
	getDocument: mocks.getDocument,
}));

vi.mock("pdfjs-dist/build/pdf.worker.mjs?worker", () => ({
	default: class MockPdfWorker {},
}));

import { isPdfRenderJob, renderJob } from "./pdf-render";

beforeEach(() => {
	mocks.getDocument.mockReset();
});

describe("pdf-render", () => {
	it("validates PdfRenderJob payloads at runtime and rejects malformed inputs", () => {
		expect(isPdfRenderJob(null)).toBe(false);
		expect(isPdfRenderJob({})).toBe(false);
		expect(
			isPdfRenderJob({
				jobId: "",
				bytes: new Uint8Array(),
				pages: [1],
				dpi: 150,
				maxEdgePx: 1000,
				format: "png",
				quality: 0.9,
			}),
		).toBe(false);
		expect(
			isPdfRenderJob({
				jobId: "j1",
				bytes: new Uint8Array([1, 2, 3]),
				pages: [1],
				dpi: 150,
				maxEdgePx: 1000,
				format: "png",
				quality: 0.9,
			}),
		).toBe(true);
	});

	it("destroys loadingTask when loadingTask.promise rejects", async () => {
		const destroy = vi.fn(async () => undefined);
		mocks.getDocument.mockReturnValue({
			promise: Promise.reject(new Error("corrupt pdf")),
			destroy,
		});
		await expect(
			renderJob({
				jobId: "j2",
				bytes: new Uint8Array([0]),
				pages: [1],
				dpi: 150,
				maxEdgePx: 1000,
				format: "jpeg",
				quality: 0.85,
			}),
		).rejects.toThrow("corrupt pdf");
		expect(destroy).toHaveBeenCalledTimes(1);
	});
});
