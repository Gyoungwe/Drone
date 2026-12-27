import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import * as privateDirModule from "../private-dir";
import { MAX_FRAME_BYTES } from "../protocol";
import type { LiteratureRecord, NshHostContext } from "../types";
import * as pdfModule from "./literature-pdf";
import { clearPreviewPageCache, previewPage } from "./literature-pdf-render";
import { pruneDiskRenderCache, renderCacheDir } from "./literature-render-cache";

const MINIMAL_PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const MINIMAL_PNG = Buffer.from(
	"89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d655320000000049454e44ae426082",
	"hex",
);

async function makeFixture(callHost?: NshHostContext["callHost"]) {
	const root = await mkdtemp(join(tmpdir(), "lit-render-"));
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
		callHost,
	};
	const sourcePath = join(docsDir, "paper.pdf");
	const data = Buffer.concat([MINIMAL_PDF, Buffer.from(`%${Math.random()}\n`)]);
	await writeFile(sourcePath, data);
	const sha256 = createHash("sha256").update(data).digest("hex");
	const managedPath = await pdfModule.storeManagedPdf(ctx, sha256, data);
	const record: LiteratureRecord = {
		id: sha256,
		sha256,
		title: "Test Paper",
		authors: "Author",
		journal: "Journal",
		year: 2026,
		doi: "",
		verification: "pending",
		abstractEn: "",
		abstractZh: "",
		previewKind: "pdf",
		previewPath: sourcePath,
		sourcePath,
		managedPath,
	};
	return { ctx, record, sourcePath };
}

function mockPdfTextDoc(options: {
	numPages?: number;
	textItems?: Array<{ str: string; transform: number[]; width: number }>;
}) {
	const numPages = options.numPages ?? 2;
	const destroy = vi.fn(async () => undefined);
	const cleanup = vi.fn();
	const page = {
		getViewport: ({ scale }: { scale: number }) => ({
			width: 1000 * scale,
			height: 1000 * scale,
			transform: [scale, 0, 0, -scale, 0, 1000 * scale],
		}),
		getTextContent: async () => ({
			items: options.textItems ?? [{ str: "Selected text", transform: [12, 0, 0, 12, 50, 100], width: 80 }],
		}),
		cleanup,
	};
	const doc = {
		numPages,
		getPage: async () => page,
	};
	return {
		pdf: {
			Util: {
				transform: (_m1: number[], m2: number[]) => m2,
			},
		},
		task: { promise: Promise.resolve(doc), destroy },
	} as unknown as Awaited<ReturnType<typeof pdfModule.openPdfDocument>>;
}

afterEach(() => {
	vi.restoreAllMocks();
	clearPreviewPageCache();
});

it("renders natively via os.renderPdfPages by default, overlays pdfjs text layer, and cleans 0o700 temp dir", async () => {
	let capturedOutputDir = "";
	let capturedMode = 0;
	const callHost = vi.fn(async (method: string, args: unknown[]) => {
		expect(method).toBe("os.renderPdfPages");
		const payload = args[0] as { outputDir: string; pages: number[]; dpi: number; maxEdgePx: number };
		expect(payload.dpi).toBe(180);
		expect(payload.maxEdgePx).toBe(1800);
		capturedOutputDir = payload.outputDir;
		if (process.platform !== "win32") capturedMode = (await stat(capturedOutputDir)).mode & 0o777;
		const pngPath = join(capturedOutputDir, `page-${payload.pages[0]}.png`);
		await writeFile(pngPath, MINIMAL_PNG);
		return { totalPages: 4, pages: [{ page: payload.pages[0], path: pngPath }] };
	});
	const { ctx, record } = await makeFixture(callHost);
	vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(async () => mockPdfTextDoc({ numPages: 4 }));

	const res = await previewPage(ctx, record, 2);
	expect(callHost).toHaveBeenCalledTimes(1);
	expect(res).toMatchObject({ pages: 4, pageCount: 4, text: "Selected text" });
	expect(res.html).toContain("data:image/png;base64,");
	expect(res.html).toContain("default-src 'none'");
	expect(res.html).toContain("Selected text");
	expect(capturedOutputDir).not.toBe("");
	if (process.platform !== "win32") expect(capturedMode).toBe(0o700);
	expect(existsSync(capturedOutputDir)).toBe(false);
});

it("downgrades native resolution when first tier exceeds 5 MB and rejects when all tiers exceed limit", async () => {
	const attempts: Array<{ maxEdgePx: number; dpi: number }> = [];
	const callHost = vi.fn(async (_method: string, args: unknown[]) => {
		const payload = args[0] as { outputDir: string; pages: number[]; dpi: number; maxEdgePx: number };
		attempts.push({ maxEdgePx: payload.maxEdgePx, dpi: payload.dpi });
		const pngPath = join(payload.outputDir, `page-${payload.pages[0]}.png`);
		const buf = payload.maxEdgePx >= 1800 ? Buffer.alloc(4_000_000, 0x41) : MINIMAL_PNG;
		await writeFile(pngPath, buf);
		return { totalPages: 2, pages: [{ page: payload.pages[0], path: pngPath }] };
	});
	const { ctx, record } = await makeFixture(callHost);
	vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(async () => mockPdfTextDoc({}));

	const res = await previewPage(ctx, record, 1);
	expect(attempts).toEqual([
		{ maxEdgePx: 1800, dpi: 180 },
		{ maxEdgePx: 1200, dpi: 144 },
	]);
	expect(res.html).toContain("data:image/png;base64,");

	clearPreviewPageCache();
	const hugeCallHost = vi.fn(async (_method: string, args: unknown[]) => {
		const payload = args[0] as { outputDir: string; pages: number[] };
		const pngPath = join(payload.outputDir, `page-${payload.pages[0]}.png`);
		await writeFile(pngPath, Buffer.alloc(4_000_000, 0x42));
		return { totalPages: 2, pages: [{ page: payload.pages[0], path: pngPath }] };
	});
	const { ctx: hugeCtx, record: hugeRecord } = await makeFixture(hugeCallHost);
	await expect(previewPage(hugeCtx, hugeRecord, 1)).rejects.toMatchObject({ code: "INVALID_FILE" });
});

it("throws PDF_PARSE_FAILED when native renderer fails or is unavailable, and still renders if pdfjs text fails", async () => {
	const failingCallHost = vi.fn(async () => {
		throw new Error("CoreGraphics failed");
	});
	const { ctx, record } = await makeFixture(failingCallHost);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(async () => mockPdfTextDoc({}));

	await expect(previewPage(ctx, record, 1)).rejects.toMatchObject({ code: "PDF_PARSE_FAILED" });
	expect(failingCallHost).toHaveBeenCalledTimes(1);

	const { ctx: noHostCtx, record: noHostRecord } = await makeFixture(undefined);
	await expect(previewPage(noHostCtx, noHostRecord, 1)).rejects.toMatchObject({ code: "PDF_PARSE_FAILED" });

	const okCallHost = vi.fn(async (_method: string, args: unknown[]) => {
		const payload = args[0] as { outputDir: string; pages: number[] };
		const pngPath = join(payload.outputDir, `page-${payload.pages[0]}.png`);
		await writeFile(pngPath, MINIMAL_PNG);
		return { totalPages: 3, pages: [{ page: payload.pages[0], path: pngPath }] };
	});
	const { ctx: okCtx, record: okRecord } = await makeFixture(okCallHost);
	vi.spyOn(pdfModule, "openPdfDocument").mockRejectedValueOnce(new Error("Corrupt text stream"));
	const res = await previewPage(okCtx, okRecord, 1);
	expect(res).toMatchObject({ pages: 3, pageCount: 3, text: "" });
	expect(res.html).toContain("data:image/png;base64,");
});

it("serves repeated page requests from LRU cache while still rejecting tampered source PDFs", async () => {
	const callHost = vi.fn(async (_method: string, args: unknown[]) => {
		const payload = args[0] as { outputDir: string; pages: number[] };
		const pngPath = join(payload.outputDir, `page-${payload.pages[0]}.png`);
		await writeFile(pngPath, MINIMAL_PNG);
		return { totalPages: 2, pages: [{ page: payload.pages[0], path: pngPath }] };
	});
	const { ctx, record, sourcePath } = await makeFixture(callHost);
	const openSpy = vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(async () => mockPdfTextDoc({}));

	const first = await previewPage(ctx, record, 1);
	const second = await previewPage(ctx, record, 1);
	expect(second).toEqual(first);
	expect(openSpy).toHaveBeenCalledTimes(1);
	expect(callHost).toHaveBeenCalledTimes(1);

	await writeFile(sourcePath, Buffer.concat([MINIMAL_PDF, Buffer.from("%tampered\n")]));
	await expect(previewPage(ctx, record, 1)).rejects.toMatchObject({ code: "INVALID_PATH" });
});

it("deduplicates concurrent renders, hits disk cache after memory clear, supports quality tiers, and attaches figure blocks", async () => {
	let resolveRender: (() => void) | undefined;
	const gate = new Promise<void>((r) => {
		resolveRender = r;
	});
	const capturedPayloads: Array<{ dpi: number; maxEdgePx: number }> = [];
	const callHost = vi.fn(async (_method: string, args: unknown[]) => {
		const payload = args[0] as { outputDir: string; pages: number[]; dpi: number; maxEdgePx: number };
		capturedPayloads.push({ dpi: payload.dpi, maxEdgePx: payload.maxEdgePx });
		await gate;
		const pngPath = join(payload.outputDir, `page-${payload.pages[0]}.png`);
		await writeFile(pngPath, MINIMAL_PNG);
		return { totalPages: 3, pages: [{ page: payload.pages[0], path: pngPath }] };
	});
	const { ctx, record } = await makeFixture(callHost);
	const openSpy = vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(async () =>
		mockPdfTextDoc({
			numPages: 3,
			textItems: [{ str: "Figure 1. Expression profile.", transform: [11, 0, 0, 11, 50, 100], width: 160 }],
		}),
	);

	// 1. Concurrent requests share one in-flight render
	const p1 = previewPage(ctx, record, 1);
	const p2 = previewPage(ctx, record, 1);
	const p3 = previewPage(ctx, record, 1);
	resolveRender?.();
	const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
	expect(r1).toEqual(r2);
	expect(r2).toEqual(r3);
	expect(callHost).toHaveBeenCalledTimes(1);
	expect(openSpy).toHaveBeenCalledTimes(1);
	expect(r1.blocks?.some((b) => b.kind === "figure")).toBe(false);
	expect(r1.blocks?.some((b) => b.kind === "caption")).toBe(true);

	// 2. Disk cache survives memory cache clear
	clearPreviewPageCache();
	const fromDisk = await previewPage(ctx, record, 1);
	expect(fromDisk).toEqual(r1);
	expect(callHost).toHaveBeenCalledTimes(1);
	expect(openSpy).toHaveBeenCalledTimes(1);

	// 3. Fast quality tier uses lower DPI/edge budget
	await previewPage(ctx, record, 2, { quality: "fast" });
	expect(capturedPayloads.at(-1)).toEqual({ dpi: 110, maxEdgePx: 1100 });
});

it("releases in-flight dedup key after failure so retries succeed, and omits duplicate figure PNG from blocks", async () => {
	let attempt = 0;
	const callHost = vi.fn(async (_method: string, args: unknown[]) => {
		attempt += 1;
		if (attempt === 1) throw new Error("Transient renderer error");
		const payload = args[0] as { outputDir: string; pages: number[]; maxEdgePx: number };
		const pngPath = join(payload.outputDir, `page-${payload.pages[0]}.png`);
		// Tier 1 produces 3.9 MiB PNG (~5.2 MiB base64 HTML > HARD_HTML_LIMIT) so tier 2 is used
		const buf = payload.maxEdgePx >= 1800 ? Buffer.alloc(3_900_000, 0x41) : MINIMAL_PNG;
		await writeFile(pngPath, buf);
		return { totalPages: 2, pages: [{ page: payload.pages[0], path: pngPath }] };
	});
	const { ctx, record } = await makeFixture(callHost);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(async () =>
		mockPdfTextDoc({
			numPages: 2,
			textItems: [{ str: "Figure 1. Large plot.", transform: [11, 0, 0, 11, 50, 100], width: 120 }],
		}),
	);

	// Concurrent callers fail together and release the in-flight key
	const failed = await Promise.allSettled([previewPage(ctx, record, 1), previewPage(ctx, record, 1)]);
	expect(failed.every((r) => r.status === "rejected")).toBe(true);
	expect(callHost).toHaveBeenCalledTimes(1);

	// Subsequent retry succeeds, downgrades tier 1 -> tier 2, and does not duplicate PNG in blocks
	const recovered = await previewPage(ctx, record, 1);
	expect(Buffer.byteLength(JSON.stringify(recovered))).toBeLessThan(MAX_FRAME_BYTES);
	expect(callHost).toHaveBeenCalledTimes(3);
	expect(recovered.blocks?.some((b) => b.kind === "figure")).toBe(false);
});

it("rejects poisoned disk cache figure URLs and prunes disk cache by LRU/bytes without removing .tmp files", async () => {
	const callHost = vi.fn(async (_method: string, args: unknown[]) => {
		const payload = args[0] as { outputDir: string; pages: number[] };
		const pngPath = join(payload.outputDir, `page-${payload.pages[0]}.png`);
		await writeFile(pngPath, MINIMAL_PNG);
		return { totalPages: 2, pages: [{ page: payload.pages[0], path: pngPath }] };
	});
	const { ctx, record } = await makeFixture(callHost);
	vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(async () => mockPdfTextDoc({}));

	const cacheDir = renderCacheDir(ctx);
	await mkdir(cacheDir, { recursive: true });
	const poisonedFile = join(cacheDir, `${record.sha256}-p1-standard.json`);
	await writeFile(
		poisonedFile,
		JSON.stringify({
			formatVersion: 3,
			result: {
				html: "<html>poison</html>",
				pages: 2,
				pageCount: 2,
				blocks: [{ kind: "figure", imageUrl: "file:///etc/passwd" }],
			},
		}),
	);

	// Poisoned disk entry and stale v2 cache must be ignored and re-rendered cleanly
	const fresh = await previewPage(ctx, record, 1);
	expect(callHost).toHaveBeenCalledTimes(1);
	expect(fresh.html).toContain("data:image/png;base64,");
	expect(fresh.blocks?.some((b) => b.kind === "figure")).toBe(false);

	clearPreviewPageCache();
	await writeFile(
		poisonedFile,
		JSON.stringify({
			formatVersion: 2,
			result: {
				html: "<html>stale-v2</html>",
				pages: 2,
				pageCount: 2,
				blocks: [{ kind: "figure", imageUrl: `data:image/png;base64,${MINIMAL_PNG.toString("base64")}` }],
			},
		}),
	);
	const refreshed = await previewPage(ctx, record, 1);
	expect(callHost).toHaveBeenCalledTimes(2);
	expect(refreshed.html).not.toContain("stale-v2");
	expect(refreshed.blocks?.some((b) => b.kind === "figure")).toBe(false);

	// Disk LRU + total byte pruning preserves active .tmp files and newest .json files
	const oldJson = join(cacheDir, `${"a".repeat(64)}-p1-fast.json`);
	const newJson = join(cacheDir, `${"b".repeat(64)}-p1-fast.json`);
	const inProgressTmp = join(cacheDir, "inflight.tmp");
	await Promise.all([
		writeFile(oldJson, "x".repeat(500)),
		writeFile(newJson, "y".repeat(500)),
		writeFile(inProgressTmp, "tmp"),
	]);
	await utimes(oldJson, new Date(1000), new Date(1000));
	await utimes(newJson, new Date(5000), new Date(5000));
	await pruneDiskRenderCache(cacheDir, { maxEntries: 2, maxTotalBytes: 600 });
	const remaining = await readdir(cacheDir);
	expect(remaining).toContain("inflight.tmp");
	expect(remaining.filter((f) => f.endsWith(".json")).length).toBeLessThanOrEqual(1);
});

it("clamps high and custom tiers to native Rust bounds, uses privatePdfStage, and isolates downgrade dirs", async () => {
	const stageSpy = vi.spyOn(privateDirModule, "privatePdfStage");
	const attempts: Array<{ outputDir: string; maxEdgePx: number; dpi: number }> = [];
	const callHost = vi.fn(async (_method: string, args: unknown[]) => {
		const payload = args[0] as { outputDir: string; pages: number[]; dpi: number; maxEdgePx: number };
		attempts.push({ outputDir: payload.outputDir, maxEdgePx: payload.maxEdgePx, dpi: payload.dpi });
		const pngPath = join(payload.outputDir, `page-${payload.pages[0]}.png`);
		// Use exclusive create ("wx") to mirror Rust AlreadyExists rejection on reused outputDir.
		const buf = payload.maxEdgePx >= 2048 ? Buffer.alloc(4_000_000, 0x41) : MINIMAL_PNG;
		await writeFile(pngPath, buf, { flag: "wx" });
		return { totalPages: 3, pages: [{ page: payload.pages[0], path: pngPath }] };
	});
	const { ctx, record } = await makeFixture(callHost);
	vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(async () => mockPdfTextDoc({ numPages: 3 }));

	const tiersOf = () => attempts.map(({ maxEdgePx, dpi }) => ({ maxEdgePx, dpi }));
	const assertIsolated = () => {
		expect(attempts[0]?.outputDir).not.toBe(attempts[1]?.outputDir);
		expect(attempts.every((a) => !existsSync(a.outputDir))).toBe(true);
	};

	// 1. quality: "high" starts at <= 2048 px / <= 220 dpi and isolates downgrade stage dirs.
	expect((await previewPage(ctx, record, 1, { quality: "high" })).html).toContain("data:image/png;base64,");
	expect(tiersOf()).toEqual([
		{ maxEdgePx: 2048, dpi: 220 },
		{ maxEdgePx: 1800, dpi: 180 },
	]);
	assertIsolated();
	expect(stageSpy).toHaveBeenCalledTimes(2);

	// 2. Oversized custom dpi/maxEdgePx clamped to <= 220 / <= 2048 with isolated downgrade dir.
	attempts.length = 0;
	const custom = await previewPage(ctx, record, 2, { dpi: 300, maxEdgePx: 3200 });
	expect(custom.html).toContain("data:image/png;base64,");
	expect(tiersOf()).toEqual([
		{ maxEdgePx: 2048, dpi: 220 },
		{ maxEdgePx: 1200, dpi: 144 },
	]);
	assertIsolated();
	expect(stageSpy).toHaveBeenCalledTimes(4);

	// 3. Undersized, negative, and non-finite custom dpi/maxEdgePx safely clamped.
	for (const c of [
		{ dpi: 30, maxEdgePx: 200, outDpi: 72, outEdge: 512 },
		{ dpi: Number.NaN, maxEdgePx: Number.POSITIVE_INFINITY, outDpi: 180, outEdge: 1800 },
		{ dpi: -100, maxEdgePx: Number.NEGATIVE_INFINITY, outDpi: 72, outEdge: 1800 },
	]) {
		attempts.length = 0;
		await previewPage(ctx, record, 3, { dpi: c.dpi, maxEdgePx: c.maxEdgePx });
		expect(tiersOf()).toEqual([{ maxEdgePx: c.outEdge, dpi: c.outDpi }]);
	}
	expect(stageSpy).toHaveBeenCalledTimes(7);
});
