import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createNshRouter } from "../router";
import type { LiteraturePageMetricsResult, LiteratureRecord, NshHostContext } from "../types";
import * as pdfModule from "./literature-pdf";
import { MAX_METRICS_PAGES } from "./literature-pdf-metrics";
import { clearPreviewPageCache } from "./literature-pdf-render";

const MINIMAL_PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

async function makePdfFixture() {
	const root = await mkdtemp(join(tmpdir(), "lit-pdf-"));
	const agentDir = join(root, "agent");
	const docsDir = join(root, "docs");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(docsDir, { recursive: true })]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	const sourcePath = join(docsDir, "sample.pdf");
	const data = Buffer.concat([MINIMAL_PDF, Buffer.from(`%${Math.random()}\n`)]);
	await writeFile(sourcePath, data);
	const sha256 = createHash("sha256").update(data).digest("hex");
	const managedPath = await pdfModule.storeManagedPdf(ctx, sha256, data);
	const record: LiteratureRecord = {
		id: sha256,
		sha256,
		title: "Metrics Paper",
		authors: "Bob",
		journal: "Cell",
		year: 2026,
		doi: "10.1000/metrics",
		verification: "verified",
		abstractEn: "",
		abstractZh: "",
		previewKind: "pdf",
		previewPath: sourcePath,
		sourcePath,
		managedPath,
	};
	const stateDir = join(agentDir, "drone", "nsh");
	await mkdir(stateDir, { recursive: true });
	await writeFile(join(stateDir, "literature.json"), JSON.stringify([record], null, 2));
	return { ctx, record, sourcePath, managedPath, router: createNshRouter(ctx) };
}

afterEach(() => {
	vi.restoreAllMocks();
	pdfModule.clearVerifiedPdfCache();
	clearPreviewPageCache();
});

it("caches verified PDF SHA-256 across reads and immediately invalidates when source or managed file changes", async () => {
	const { ctx, record, sourcePath } = await makePdfFixture();
	expect(pdfModule.isPdfShaCached(sourcePath)).toBe(false);

	const first = await pdfModule.readRecordPdfWithPath(ctx, record);
	expect(first.sha256).toBe(record.sha256);
	expect(pdfModule.isPdfShaCached(sourcePath)).toBe(true);
	expect(pdfModule.isPdfShaCached(first.safePath)).toBe(true);

	const second = await pdfModule.readRecordPdfWithPath(ctx, record);
	expect(second.sha256).toBe(record.sha256);

	// Tampering source file (size + mtime change) must invalidate cache and reject
	await writeFile(sourcePath, Buffer.concat([MINIMAL_PDF, Buffer.from("%tampered-source\n")]));
	await expect(pdfModule.readRecordPdfWithPath(ctx, record)).rejects.toMatchObject({ code: "INVALID_PATH" });
	expect(pdfModule.isPdfShaCached(sourcePath)).toBe(false);
});

it("returns all page dimensions via literature.pageMetrics and caches results per PDF SHA-256", async () => {
	const { record, router } = await makePdfFixture();
	const cleanup = vi.fn();
	const destroy = vi.fn(async () => undefined);
	const viewports = [
		{ width: 612, height: 792 },
		{ width: 595.28, height: 841.89 },
		{ width: 841.89, height: 595.28 },
	];
	const openSpy = vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(
		async () =>
			({
				pdf: {} as never,
				task: {
					promise: Promise.resolve({
						numPages: viewports.length,
						getPage: async (n: number) => ({
							getViewport: () => viewports[n - 1],
							cleanup,
						}),
					}),
					destroy,
				},
			}) as unknown as Awaited<ReturnType<typeof pdfModule.openPdfDocument>>,
	);

	const first = (await router.invoke("literature.pageMetrics", [record.id])) as LiteraturePageMetricsResult;
	expect(first).toEqual({
		paperId: record.id,
		pageCount: 3,
		pages: [
			{ page: 1, width: 612, height: 792 },
			{ page: 2, width: 595.28, height: 841.89 },
			{ page: 3, width: 841.89, height: 595.28 },
		],
	});
	expect(openSpy).toHaveBeenCalledTimes(1);
	expect(cleanup).toHaveBeenCalledTimes(3);
	expect(destroy).toHaveBeenCalledTimes(1);

	// Cached hit does not reopen pdfjs document
	const second = (await router.invoke("literature.pageMetrics", [record.id])) as LiteraturePageMetricsResult;
	expect(second).toEqual(first);
	expect(openSpy).toHaveBeenCalledTimes(1);
});

it("deduplicates concurrent pageMetrics requests and rejects PDFs exceeding MAX_METRICS_PAGES", async () => {
	const { record, router } = await makePdfFixture();
	let release: (() => void) | undefined;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const openSpy = vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(
		async () =>
			({
				pdf: {} as never,
				task: {
					promise: gate.then(() => ({
						numPages: 2,
						getPage: async () => ({ getViewport: () => ({ width: 600, height: 800 }), cleanup: vi.fn() }),
					})),
					destroy: vi.fn(async () => undefined),
				},
			}) as unknown as Awaited<ReturnType<typeof pdfModule.openPdfDocument>>,
	);

	const reqs = [
		router.invoke("literature.pageMetrics", [record.id]),
		router.invoke("literature.pageMetrics", [record.id]),
		router.invoke("literature.pageMetrics", [record.id]),
	];
	release?.();
	const [a, b, c] = (await Promise.all(reqs)) as LiteraturePageMetricsResult[];
	expect(openSpy).toHaveBeenCalledTimes(1);
	expect(a).toEqual(b);
	expect(b).toEqual(c);

	// Exceeding MAX_METRICS_PAGES fails closed with INVALID_FILE
	clearPreviewPageCache();
	openSpy.mockImplementationOnce(
		async () =>
			({
				pdf: {} as never,
				task: {
					promise: Promise.resolve({ numPages: MAX_METRICS_PAGES + 1, getPage: vi.fn() }),
					destroy: vi.fn(async () => undefined),
				},
			}) as unknown as Awaited<ReturnType<typeof pdfModule.openPdfDocument>>,
	);
	await expect(router.invoke("literature.pageMetrics", [record.id])).rejects.toMatchObject({
		code: "INVALID_FILE",
	});
});
