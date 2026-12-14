import { execFile } from "node:child_process";
import { type BigIntStats, constants } from "node:fs";
import { mkdtemp, open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	PDF_RENDER_MAX_PAGE_BYTES,
	PDF_RENDER_MAX_TOTAL_BYTES,
	type PdfPageRenderOutput,
	type PdfPageRenderParams,
	type RenderedPdfPageImage,
} from "../extensions/pdf-render-bridge";
import { privatePdfStage, windowsPowerShell } from "./private-dir";
import type { HostCallInvoker } from "./types";

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
/** Skip spawning macOS `sips` when the Rust-rendered PNG already fits comfortably within the page byte budget. */
const PNG_FAST_PATH_BYTES = Math.floor(PDF_RENDER_MAX_PAGE_BYTES / 2);

function positive(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

async function readPrivateFile(path: string, expected?: number, before?: BigIntStats) {
	const win = process.platform === "win32";
	if (win && !before) throw new Error("Invalid staged PDF file");
	const file = await open(path, win ? "r" : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (before) {
			const actual = await file.stat({ bigint: true });
			if (actual.ino !== before.ino || actual.dev !== before.dev) throw new Error("Staged PDF changed");
		}
		const info = await file.stat();
		if (
			!info.isFile() ||
			info.nlink !== 1 ||
			(!win && info.uid !== process.getuid?.()) ||
			info.size < 1 ||
			info.size > PDF_RENDER_MAX_PAGE_BYTES ||
			(expected !== undefined && (info.size !== expected || (!win && (info.mode & 0o777) !== 0o600)))
		)
			throw new Error("Invalid staged PDF file");
		const data = Buffer.alloc(info.size + 1);
		const { bytesRead } = await file.read(data);
		if (bytesRead !== info.size) throw new Error("Staged PDF length changed");
		return data.subarray(0, bytesRead);
	} finally {
		await file.close();
	}
}

async function toJpeg(png: Buffer, quality: number, dir: string, page: number, timeout: number) {
	if (process.platform === "win32") {
		// Pass only the verified bytes to Windows Imaging Component.
		const conversion = windowsPowerShell(
			`
Add-Type -AssemblyName PresentationCore
$inputStream = [Console]::OpenStandardInput()
$buffer = [IO.MemoryStream]::new()
$inputStream.CopyTo($buffer)
$buffer.Position = 0
$decoder = [Windows.Media.Imaging.PngBitmapDecoder]::new($buffer, 'PreservePixelFormat', 'OnLoad')
$encoder = [Windows.Media.Imaging.JpegBitmapEncoder]::new()
$encoder.QualityLevel = [int]$env:DRONE_QUALITY
$encoder.Frames.Add($decoder.Frames[0])
$outputStream = [IO.MemoryStream]::new()
$encoder.Save($outputStream)
$outputStream.WriteTo([Console]::OpenStandardOutput())
`,
			{ DRONE_QUALITY: String(Math.round(quality * 100)) },
			timeout,
			PDF_RENDER_MAX_PAGE_BYTES,
		);
		conversion.child.stdin?.on("error", () => conversion.child.kill()).end(png);
		const { stdout } = await conversion;
		if (stdout.readUInt16BE(0) !== 0xffd8) throw new Error("Invalid converted JPEG");
		return stdout;
	}
	const conversion = await mkdtemp(join(dir, `jpeg-${page}-`));
	const source = join(conversion, "verified.png");
	const target = join(conversion, "converted.jpg");
	await writeFile(source, png, { flag: "wx", mode: 0o600 });
	await promisify(execFile)(
		"/usr/bin/sips",
		[
			"-s",
			"format",
			"jpeg",
			"-s",
			"formatOptions",
			String(Math.round(quality * 100)),
			source,
			"--out",
			target,
		],
		{ timeout },
	);
	const data = await readPrivateFile(target);
	if (data.readUInt16BE(0) !== 0xffd8) throw new Error("Invalid converted JPEG");
	return data;
}

async function readPage(
	raw: unknown,
	page: number,
	dir: string,
	params: PdfPageRenderParams,
	budget: number,
	identity?: BigIntStats,
) {
	const path = join(dir, `page-${page}.png`);
	if (!raw || typeof raw !== "object") throw new Error("Missing staged PDF page");
	const row = raw as Record<string, unknown>;
	const { bytes, width, height } = row;
	if (
		row.path !== path ||
		row.page !== page ||
		row.mimeType !== "image/png" ||
		!positive(bytes) ||
		bytes > budget ||
		!positive(width) ||
		!positive(height) ||
		Math.max(width, height) > params.maxEdgePx
	)
		throw new Error("Invalid staged PDF metadata");
	const png = await readPrivateFile(path, bytes, identity);
	if (
		!png.subarray(0, 8).equals(pngSignature) ||
		png.toString("ascii", 12, 16) !== "IHDR" ||
		png.readUInt32BE(16) !== width ||
		png.readUInt32BE(20) !== height
	)
		throw new Error("Invalid staged PNG");
	const needsJpegConversion =
		params.format === "jpeg" && (process.platform === "win32" || png.length > PNG_FAST_PATH_BYTES);
	const mimeType: RenderedPdfPageImage["mimeType"] = needsJpegConversion ? "image/jpeg" : "image/png";
	const data = needsJpegConversion ? await toJpeg(png, params.quality, dir, page, params.timeoutMs) : png;
	return {
		bytes,
		image: { page, width, height, mimeType, bytes: data.length, data: data.toString("base64") },
	};
}

// Called after the extension bridge validates the source against the session roots.
export async function renderStagedPdf(
	callHost: HostCallInvoker,
	params: PdfPageRenderParams,
): Promise<PdfPageRenderOutput> {
	const stage = await privatePdfStage();
	const outputDir = stage.dir;
	try {
		const result = await callHost(
			"os.renderPdfPages",
			[{ ...params, outputDir, format: "png" }],
			params.timeoutMs,
		);
		const identities = await stage.verify(params.pages);
		if (!result || typeof result !== "object") throw new Error("Missing native PDF result");
		const { totalPages, pages } = result as Record<string, unknown>;
		if (!positive(totalPages) || !Array.isArray(pages) || pages.length !== params.pages.length)
			throw new Error("Invalid native PDF result");
		let budget = PDF_RENDER_MAX_TOTAL_BYTES;
		let outputBudget = PDF_RENDER_MAX_TOTAL_BYTES;
		const images: RenderedPdfPageImage[] = [];
		for (const [i, page] of params.pages.entries()) {
			if (page > totalPages) throw new Error("Invalid PDF page number");
			const { image, bytes } = await readPage(pages[i], page, outputDir, params, budget, identities[i]);
			budget -= bytes;
			outputBudget -= image.bytes;
			if (outputBudget < 0) throw new Error("PDF output too large");
			images.push(image);
		}
		return { totalPages, pages: images };
	} finally {
		await stage.remove();
	}
}
