import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { atomicWriteFile } from "../../atomic-write";
import { droneDir } from "../../storage/drone-dir";
import {
	type LiteraturePreviewResult,
	type LiteratureRecord,
	type NshHostContext,
	NshHostError,
} from "../types";
import { assertPathWithinRoots, publicPath } from "./workspace";

export const MAX_PDF_FILE_BYTES = 128 * 1024 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/i;

interface PdfJsAssets {
	cMapUrl?: string;
	cMapPacked?: boolean;
	standardFontDataUrl?: string;
}

const pdfAssetsCache = new Map<"default", PdfJsAssets>();

export function mapFsError(err: unknown, fallbackMessage = "Invalid path"): never {
	if (err instanceof NshHostError) throw err;
	const code = (err as NodeJS.ErrnoException | null)?.code;
	if (code === "ENOENT") throw new NshHostError("FILE_NOT_FOUND", "PDF file not found");
	if (code === "EPERM" || code === "EACCES")
		throw new NshHostError("PERMISSION_DENIED", "Permission denied while reading PDF file");
	if (code === "ELOOP") throw new NshHostError("INVALID_PATH", "Symbolic links are not allowed");
	throw new NshHostError("INVALID_PATH", fallbackMessage);
}

export function literatureFilesDir(ctx: Pick<NshHostContext, "agentDir">): string {
	return join(droneDir(ctx.agentDir), "nsh", "literature-files");
}

export function resolveRecordSha(record: Pick<LiteratureRecord, "id" | "sha256">): string | null {
	if (record.sha256 && SHA256_RE.test(record.sha256)) return record.sha256.toLowerCase();
	if (SHA256_RE.test(record.id)) return record.id.toLowerCase();
	return null;
}

function assertSha256(sha256: string): string {
	if (!SHA256_RE.test(sha256)) throw new NshHostError("INVALID_ARGS", "Invalid literature SHA-256");
	return sha256.toLowerCase();
}

export function managedPdfPath(ctx: Pick<NshHostContext, "agentDir">, sha256: string): string {
	return join(literatureFilesDir(ctx), `${assertSha256(sha256)}.pdf`);
}

export function pageCachePath(ctx: Pick<NshHostContext, "agentDir">, sha256: string): string {
	return join(literatureFilesDir(ctx), `${assertSha256(sha256)}.pages.json`);
}

export async function assertNoSymlinks(paths: readonly string[]): Promise<void> {
	for (const p of paths) {
		const info = await lstat(p).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return null;
		});
		if (info?.isSymbolicLink()) throw new NshHostError("INVALID_PATH", "Symbolic links are not allowed");
	}
}

export async function storeManagedPdf(
	ctx: Pick<NshHostContext, "agentDir">,
	sha256: string,
	data: Buffer,
): Promise<string> {
	const dir = literatureFilesDir(ctx);
	const target = managedPdfPath(ctx, sha256);
	await assertNoSymlinks([droneDir(ctx.agentDir), join(droneDir(ctx.agentDir), "nsh"), dir, target]);
	await mkdir(dir, { recursive: true });
	await atomicWriteFile(target, data, { mode: 0o600 });
	return target;
}

export function toPdfFactoryDirUrl(dir: string): string {
	const posix = dir.replaceAll("\\", "/");
	if (posix === "/") return "/";
	return `${posix.replace(/\/+$/, "")}/`;
}

export async function removeManagedFiles(
	ctx: Pick<NshHostContext, "agentDir">,
	sha256: string,
): Promise<void> {
	if (!SHA256_RE.test(sha256)) return;
	const dir = literatureFilesDir(ctx);
	const pdfTarget = managedPdfPath(ctx, sha256);
	const cacheTarget = pageCachePath(ctx, sha256);
	await assertNoSymlinks([
		droneDir(ctx.agentDir),
		join(droneDir(ctx.agentDir), "nsh"),
		dir,
		pdfTarget,
		cacheTarget,
	]);
	if (!existsSync(dir)) return;
	const realDir = await realpath(dir);
	const safePdf = await assertPathWithinRoots(pdfTarget, [dir]);
	const safeCache = await assertPathWithinRoots(cacheTarget, [dir]);
	if (dirname(safePdf) !== realDir || dirname(safeCache) !== realDir) {
		throw new NshHostError("INVALID_PATH", "Managed file path escapes managed directory");
	}
	for (const target of [safePdf, safeCache]) {
		const info = await lstat(target).catch((err: NodeJS.ErrnoException) => {
			if (err.code !== "ENOENT") throw err;
			return null;
		});
		if (info && (info.isSymbolicLink() || !info.isFile())) {
			throw new NshHostError("INVALID_PATH", "Expected regular managed file");
		}
	}
	await Promise.all([rm(safePdf, { force: true }), rm(safeCache, { force: true })]);
}

export async function readPdfBytes(path: string, maxBytes = MAX_PDF_FILE_BYTES): Promise<Buffer> {
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		handle = await open(path, flags);
	} catch (err) {
		mapFsError(err, "Unable to open PDF file");
	}
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new NshHostError("INVALID_PATH", "Select regular PDF files");
		if (stat.size > maxBytes) {
			throw new NshHostError(
				"IMPORT_FILE_TOO_LARGE",
				`PDF exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`,
			);
		}
		const data = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < data.length) {
			const { bytesRead } = await handle.read(data, offset, data.length - offset);
			if (!bytesRead) throw new NshHostError("PDF_PARSE_FAILED", "Unexpected end of PDF file");
			offset += bytesRead;
		}
		if (data.toString("ascii", 0, 5) !== "%PDF-")
			throw new NshHostError("PDF_PARSE_FAILED", "File is not a valid PDF document");
		return data;
	} finally {
		await handle.close();
	}
}

export function resolvePdfJsAssets(): PdfJsAssets {
	const cached = pdfAssetsCache.get("default");
	if (cached) return cached;
	try {
		const req = createRequire(import.meta.url);
		const root = dirname(req.resolve("pdfjs-dist/package.json"));
		const cmaps = join(root, "cmaps");
		const fonts = join(root, "standard_fonts");
		const resolved: PdfJsAssets = {
			...(existsSync(cmaps) ? { cMapUrl: toPdfFactoryDirUrl(cmaps), cMapPacked: true } : {}),
			...(existsSync(fonts) ? { standardFontDataUrl: toPdfFactoryDirUrl(fonts) } : {}),
		};
		pdfAssetsCache.set("default", resolved);
		return resolved;
	} catch {
		const empty: PdfJsAssets = {};
		pdfAssetsCache.set("default", empty);
		return empty;
	}
}

export async function openPdfDocument(data: Buffer) {
	const pdf = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const assets = resolvePdfJsAssets();
	const task = pdf.getDocument({
		data: new Uint8Array(data),
		verbosity: 0,
		useSystemFonts: false,
		...assets,
	});
	return { pdf, task };
}

async function verifySourceUntampered(
	sourcePath: string | undefined,
	expectedSha: string | null,
): Promise<void> {
	if (!sourcePath || !expectedSha || !isAbsolute(sourcePath)) return;
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(sourcePath);
	} catch {
		return;
	}
	if (info.isSymbolicLink() || !info.isFile()) return;
	let data: Buffer;
	try {
		data = await readPdfBytes(sourcePath);
	} catch (err) {
		if (err instanceof NshHostError && err.code === "PDF_PARSE_FAILED") {
			throw new NshHostError("INVALID_PATH", "Source PDF content has changed");
		}
		return;
	}
	if (createHash("sha256").update(data).digest("hex") !== expectedSha) {
		throw new NshHostError("INVALID_PATH", "Source PDF content has changed");
	}
}

export async function readRecordPdf(ctx: NshHostContext, record: LiteratureRecord): Promise<Buffer> {
	if (record.previewKind !== "pdf") throw new NshHostError("INVALID_PATH", "Record is not a local PDF");
	const filesDir = literatureFilesDir(ctx);
	const expectedSha = resolveRecordSha(record);
	const managedCandidate = record.managedPath || (expectedSha ? managedPdfPath(ctx, expectedSha) : undefined);
	if (managedCandidate && existsSync(managedCandidate)) {
		await verifySourceUntampered(record.sourcePath, expectedSha);
		await assertNoSymlinks([
			droneDir(ctx.agentDir),
			join(droneDir(ctx.agentDir), "nsh"),
			filesDir,
			managedCandidate,
		]);
		const safeManaged = await assertPathWithinRoots(managedCandidate, [filesDir]);
		const data = await readPdfBytes(safeManaged);
		if (expectedSha && createHash("sha256").update(data).digest("hex") !== expectedSha)
			throw new NshHostError("INVALID_PATH", "Managed PDF content has changed");
		return data;
	}
	const fallback = record.sourcePath || record.previewPath;
	if (!fallback || !isAbsolute(fallback))
		throw new NshHostError("FILE_NOT_FOUND", "Local PDF file not found");
	let canonical: string;
	try {
		if ((await lstat(fallback)).isSymbolicLink())
			throw new NshHostError("INVALID_PATH", "Symbolic links are not allowed");
		canonical = await realpath(fallback);
	} catch (err) {
		mapFsError(err, "Local PDF file not found");
	}
	const safePath = await publicPath(ctx, canonical);
	const data = await readPdfBytes(safePath);
	if (expectedSha && createHash("sha256").update(data).digest("hex") !== expectedSha)
		throw new NshHostError("INVALID_PATH", "Source PDF content has changed");
	return data;
}

function escapeHtml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function buildPreviewHtml(image: string, spans: readonly string[]): string {
	return `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>
body{position:relative;margin:0;overflow-x:hidden}img{width:100%;display:block;user-select:none;-webkit-user-select:none}
span{position:absolute;color:transparent;white-space:pre;line-height:1;transform-origin:left top}span::selection{background:#a9caff80}
</style><img src="${image}">${spans.join("")}
<script>
function align(){const w=document.body.clientWidth,s=Array.from(document.querySelectorAll("span")),k=s.map(e=>w*Number(e.dataset.width)/e.offsetWidth);s.forEach((e,i)=>{if(Number.isFinite(k[i])&&k[i]>0)e.style.transform="scaleX("+k[i]+")"})}
window.onresize=align;align();
document.onmouseup=()=>{const t=String(getSelection()).trim();if(t)window.nsh.postMessage(t.slice(0,4000))}
</script>`;
}

export async function previewPage(
	ctx: NshHostContext,
	record: LiteratureRecord,
	number: unknown,
): Promise<LiteraturePreviewResult> {
	if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1)
		throw new NshHostError("INVALID_ARGS", "Page number must be a positive integer");
	const data = await readRecordPdf(ctx, record);
	const { pdf, task } = await openPdfDocument(data);
	try {
		const doc = await task.promise;
		if (number > doc.numPages) throw new NshHostError("INVALID_ARGS", "Page number out of range");
		const page = await doc.getPage(number);
		try {
			const size = page.getViewport({ scale: 1 });
			const viewport = page.getViewport({ scale: 2000 / Math.max(size.width, size.height) });
			const factory = doc.canvasFactory as {
				create(
					width: number,
					height: number,
				): { canvas: { toDataURL(type: string, quality: number): string } };
			};
			const { canvas } = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
			await page.render({ canvas, viewport }).promise;
			const image = canvas.toDataURL("image/jpeg", 0.9);
			const content = await page.getTextContent();
			const textParts: string[] = [];
			const spans = content.items.flatMap((item) => {
				if (!("str" in item) || !item.str.trim()) return [];
				textParts.push(item.str);
				const matrix = pdf.Util.transform(viewport.transform, item.transform);
				const height = Math.hypot(matrix[2], matrix[3]);
				const left = (100 * matrix[4]) / viewport.width;
				const top = (100 * (matrix[5] - height * 0.85)) / viewport.height;
				const width = item.width / size.width;
				return [
					`<span data-width="${width}" style="left:${left}%;top:${top}%;font-size:${(100 * height) / viewport.width}vw">${escapeHtml(item.str)}</span>`,
				];
			});
			const html = buildPreviewHtml(image, spans);
			if (Buffer.byteLength(html) > 5_000_000)
				throw new NshHostError("INVALID_FILE", "Rendered page exceeds response limit");
			return { html, pages: doc.numPages, pageCount: doc.numPages, text: textParts.join(" ") };
		} finally {
			page.cleanup();
		}
	} catch (err) {
		if (err instanceof NshHostError) throw err;
		throw new NshHostError("PDF_PARSE_FAILED", "Failed to render PDF page");
	} finally {
		await task.destroy().catch(() => undefined);
	}
}
