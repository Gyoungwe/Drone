import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	PDF_RENDER_MAX_PAGE_BYTES,
	PDF_RENDER_MAX_TOTAL_BYTES,
	type PdfPageRenderParams,
	type PdfPageRenderOutput,
	type RenderedPdfPageImage,
} from "../extensions/pdf-render-bridge";
import type { HostCallInvoker } from "./types";

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

function positive(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

async function readPrivateFile(path: string, expected?: number) {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (
			!info.isFile() ||
			info.nlink !== 1 ||
			info.uid !== process.getuid?.() ||
			info.size < 1 ||
			info.size > PDF_RENDER_MAX_PAGE_BYTES ||
			(expected !== undefined && (info.size !== expected || (info.mode & 0o777) !== 0o600))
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
	const png = await readPrivateFile(path, bytes);
	if (
		!png.subarray(0, 8).equals(pngSignature) ||
		png.toString("ascii", 12, 16) !== "IHDR" ||
		png.readUInt32BE(16) !== width ||
		png.readUInt32BE(20) !== height
	)
		throw new Error("Invalid staged PNG");
	const mimeType: RenderedPdfPageImage["mimeType"] = params.format === "jpeg" ? "image/jpeg" : "image/png";
	const data =
		params.format === "jpeg" ? await toJpeg(png, params.quality, dir, page, params.timeoutMs) : png;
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
	const outputDir = await mkdtemp(join(await realpath(tmpdir()), "drone-pdf-"));
	try {
		const original = await lstat(outputDir);
		const result = await callHost(
			"os.renderPdfPages",
			[{ ...params, outputDir, format: "png" }],
			params.timeoutMs,
		);
		const current = await lstat(outputDir);
		if (
			!current.isDirectory() ||
			current.ino !== original.ino ||
			current.dev !== original.dev ||
			(current.mode & 0o777) !== 0o700
		)
			throw new Error("Invalid PDF output directory");
		if (!result || typeof result !== "object") throw new Error("Missing native PDF result");
		const { totalPages, pages } = result as Record<string, unknown>;
		if (!positive(totalPages) || !Array.isArray(pages) || pages.length !== params.pages.length)
			throw new Error("Invalid native PDF result");
		let budget = PDF_RENDER_MAX_TOTAL_BYTES;
		const images: RenderedPdfPageImage[] = [];
		for (const [i, page] of params.pages.entries()) {
			if (page > totalPages) throw new Error("Invalid PDF page number");
			const { image, bytes } = await readPage(pages[i], page, outputDir, params, budget);
			budget -= bytes;
			images.push(image);
		}
		return { totalPages, pages: images };
	} finally {
		await rm(outputDir, { recursive: true, force: true });
	}
}
