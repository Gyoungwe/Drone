import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { LiteratureRecord, NshHostContext } from "../types";
import * as pdfModule from "./literature-pdf";
import { clearPreviewPageCache, previewPage } from "./literature-pdf-render";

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

function mockPdfDoc(options: {
	numPages?: number;
	onRender?: (scale: number, quality: number) => string;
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
		render: ({ viewport }: { viewport: { width: number } }) => ({
			promise: Promise.resolve().then(() => {
				if (options.onRender) {
					(page as { _lastScale?: number })._lastScale = viewport.width / 1000;
				}
			}),
		}),
		cleanup,
	};
	const doc = {
		numPages,
		getPage: async () => page,
		canvasFactory: {
			create: (width: number) => ({
				canvas: {
					toDataURL: (_type: string, quality: number) => {
						const scale = width / 1000;
						return options.onRender ? options.onRender(scale, quality) : "data:image/jpeg;base64,AAA";
					},
				},
			}),
		},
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

it("downgrades quality/resolution adaptively when first tier exceeds 4.8 MB and rejects above 5 MB", async () => {
	const { ctx, record } = await makeFixture();
	const attempts: Array<{ scale: number; quality: number }> = [];
	vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(async () =>
		mockPdfDoc({
			onRender: (scale, quality) => {
				attempts.push({ scale, quality });
				const size = quality >= 0.85 ? 4_900_000 : 128;
				return `data:image/jpeg;base64,${"A".repeat(size)}`;
			},
		}),
	);

	const res = await previewPage(ctx, record, 1);
	expect(attempts).toEqual([
		{ scale: 2, quality: 0.88 },
		{ scale: 1.6, quality: 0.78 },
	]);
	expect(res.html).toContain("data:image/jpeg;base64,");
	expect(res.html).toContain("default-src 'none'");

	clearPreviewPageCache();
	vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(async () =>
		mockPdfDoc({
			onRender: () => `data:image/jpeg;base64,${"B".repeat(5_100_000)}`,
		}),
	);
	await expect(previewPage(ctx, record, 1)).rejects.toMatchObject({ code: "INVALID_FILE" });
});

it("falls back to os.renderPdfPages when pdfjs fails, keeps text overlay, and cleans temp dir", async () => {
	let capturedOutputDir = "";
	const callHost = vi.fn(async (method: string, args: unknown[]) => {
		expect(method).toBe("os.renderPdfPages");
		const payload = args[0] as { outputDir: string; pages: number[] };
		capturedOutputDir = payload.outputDir;
		const pngPath = join(capturedOutputDir, `page-${payload.pages[0]}.png`);
		await writeFile(pngPath, MINIMAL_PNG);
		return { totalPages: 4, pages: [{ page: payload.pages[0], path: pngPath }] };
	});
	const { ctx, record } = await makeFixture(callHost);
	const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(async () =>
		mockPdfDoc({
			numPages: 4,
			onRender: () => {
				throw new Error("Skia canvas crash");
			},
		}),
	);

	const res = await previewPage(ctx, record, 2);
	expect(callHost).toHaveBeenCalledTimes(1);
	expect(errorSpy).toHaveBeenCalled();
	expect(res).toMatchObject({ pages: 4, pageCount: 4, text: "Selected text" });
	expect(res.html).toContain("data:image/png;base64,");
	expect(res.html).toContain("Selected text");
	expect(capturedOutputDir).not.toBe("");
	expect(existsSync(capturedOutputDir)).toBe(false);
});

it("throws PDF_PARSE_FAILED when both pdfjs and native fallback fail", async () => {
	const callHost = vi.fn(async () => {
		throw new Error("CoreGraphics failed");
	});
	const { ctx, record } = await makeFixture(callHost);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(async () =>
		mockPdfDoc({
			onRender: () => {
				throw new Error("pdfjs render failed");
			},
		}),
	);

	await expect(previewPage(ctx, record, 1)).rejects.toMatchObject({ code: "PDF_PARSE_FAILED" });
	expect(callHost).toHaveBeenCalledTimes(1);
});

it("serves repeated page requests from LRU cache while still rejecting tampered source PDFs", async () => {
	const { ctx, record, sourcePath } = await makeFixture();
	const openSpy = vi.spyOn(pdfModule, "openPdfDocument").mockImplementation(async () => mockPdfDoc({}));

	const first = await previewPage(ctx, record, 1);
	const second = await previewPage(ctx, record, 1);
	expect(second).toEqual(first);
	expect(openSpy).toHaveBeenCalledTimes(1);

	await writeFile(sourcePath, Buffer.concat([MINIMAL_PDF, Buffer.from("%tampered\n")]));
	await expect(previewPage(ctx, record, 1)).rejects.toMatchObject({ code: "INVALID_PATH" });
});
