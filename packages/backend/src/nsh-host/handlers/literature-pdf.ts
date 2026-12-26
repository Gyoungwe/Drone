import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { atomicWriteFile } from "../../atomic-write";
import { droneDir } from "../../storage/drone-dir";
import { type LiteratureRecord, type NshHostContext, NshHostError } from "../types";
import { deletePdfPageMetricsForSha } from "./literature-pdf-metrics";
import { removeDiskRenderCacheForSha } from "./literature-render-cache";
import { assertPathWithinRoots, publicPath } from "./workspace";

export const MAX_PDF_FILE_BYTES = 128 * 1024 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const VERIFIED_SHA_CACHE_LIMIT = 64;

interface PdfJsAssets {
	cMapUrl?: string;
	cMapPacked?: boolean;
	standardFontDataUrl?: string;
}

interface FileStamp {
	readonly dev: number;
	readonly ino: number;
	readonly size: number;
	readonly mtimeMs: number;
	readonly ctimeMs: number;
}
interface VerifiedShaEntry extends FileStamp {
	readonly sha256: string;
}

function toFileStamp(s: FileStamp): FileStamp {
	return { dev: s.dev, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs };
}

function sameFileStamp(a: FileStamp, b: FileStamp): boolean {
	return (
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.mtimeMs === b.mtimeMs &&
		a.ctimeMs === b.ctimeMs
	);
}

const pdfAssetsCache = new Map<"default", PdfJsAssets>();
const verifiedShaCache = new Map<string, VerifiedShaEntry>();

export function clearVerifiedPdfCache(): void {
	verifiedShaCache.clear();
}

export function isPdfShaCached(filePath: string): boolean {
	return verifiedShaCache.has(filePath);
}

function setLruEntry<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
	if (map.has(key)) map.delete(key);
	while (map.size >= limit) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
	map.set(key, value);
}

function getCachedSha(filePath: string, s: FileStamp): string | undefined {
	const hit = verifiedShaCache.get(filePath);
	if (!hit || !sameFileStamp(hit, s)) return undefined;
	verifiedShaCache.delete(filePath);
	verifiedShaCache.set(filePath, hit);
	return hit.sha256;
}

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
	verifiedShaCache.delete(target);
	const realTarget = await realpath(target).catch(() => null);
	if (realTarget) verifiedShaCache.delete(realTarget);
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
	verifiedShaCache.delete(safePdf);
	deletePdfPageMetricsForSha(sha256);
	await Promise.all([
		rm(safePdf, { force: true }),
		rm(safeCache, { force: true }),
		removeDiskRenderCacheForSha(ctx, sha256),
	]);
}

async function readPdfBytesWithStamp(
	path: string,
	maxBytes = MAX_PDF_FILE_BYTES,
): Promise<{ data: Buffer; stamp: FileStamp }> {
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
		return { data, stamp: toFileStamp(stat) };
	} finally {
		await handle.close();
	}
}

export async function readPdfBytes(path: string, maxBytes = MAX_PDF_FILE_BYTES): Promise<Buffer> {
	return (await readPdfBytesWithStamp(path, maxBytes)).data;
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

async function computeOrReuseSha(
	filePath: string,
	s: FileStamp,
): Promise<{ sha256: string; stamp: FileStamp; data?: Buffer }> {
	const cached = getCachedSha(filePath, s);
	if (cached) return { sha256: cached, stamp: toFileStamp(s) };
	const { data, stamp } = await readPdfBytesWithStamp(filePath);
	const sha256 = createHash("sha256").update(data).digest("hex");
	setLruEntry(verifiedShaCache, filePath, { ...stamp, sha256 }, VERIFIED_SHA_CACHE_LIMIT);
	return { sha256, stamp, data };
}

async function verifySourceUntampered(
	sourcePath: string | undefined,
	expectedSha: string | null,
): Promise<void> {
	if (!sourcePath || !expectedSha || !isAbsolute(sourcePath)) return;
	const info = await lstat(sourcePath).catch(() => null);
	if (!info || info.isSymbolicLink() || !info.isFile()) return;
	let actualSha: string;
	try {
		actualSha = (await computeOrReuseSha(sourcePath, info)).sha256;
	} catch (err) {
		verifiedShaCache.delete(sourcePath);
		if (err instanceof NshHostError && err.code === "PDF_PARSE_FAILED") {
			throw new NshHostError("INVALID_PATH", "Source PDF content has changed");
		}
		return;
	}
	if (actualSha !== expectedSha) {
		verifiedShaCache.delete(sourcePath);
		throw new NshHostError("INVALID_PATH", "Source PDF content has changed");
	}
}

export interface VerifiedRecordPdf {
	data: Buffer;
	safePath: string;
	sha256: string;
}

async function verifyRegularPdfFile(
	filePath: string,
	expectedSha: string | null,
	mismatchMsg: string,
): Promise<{
	safePath: string;
	sha256: string;
	stamp: FileStamp;
	expectedSha: string | null;
	data?: Buffer;
}> {
	const info = await lstat(filePath).catch((err) => mapFsError(err, "Local PDF file not found"));
	if (info.isSymbolicLink() || !info.isFile())
		throw new NshHostError("INVALID_PATH", "Select regular PDF files");
	const { sha256, stamp, data } = await computeOrReuseSha(filePath, info);
	if (expectedSha && sha256 !== expectedSha) {
		verifiedShaCache.delete(filePath);
		throw new NshHostError("INVALID_PATH", mismatchMsg);
	}
	return { safePath: filePath, sha256, stamp, expectedSha, data };
}

export async function verifyRecordPdfSha(
	ctx: NshHostContext,
	record: LiteratureRecord,
): Promise<{
	safePath: string;
	sha256: string;
	stamp: FileStamp;
	expectedSha: string | null;
	data?: Buffer;
}> {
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
		return verifyRegularPdfFile(safeManaged, expectedSha, "Managed PDF content has changed");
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
	return verifyRegularPdfFile(
		await publicPath(ctx, canonical),
		expectedSha,
		"Source PDF content has changed",
	);
}

export async function readRecordPdfWithPath(
	ctx: NshHostContext,
	record: LiteratureRecord,
): Promise<VerifiedRecordPdf> {
	const verified = await verifyRecordPdfSha(ctx, record);
	if (verified.data) return { data: verified.data, safePath: verified.safePath, sha256: verified.sha256 };
	const { data, stamp } = await readPdfBytesWithStamp(verified.safePath);
	if (sameFileStamp(stamp, verified.stamp)) {
		return { data, safePath: verified.safePath, sha256: verified.sha256 };
	}
	verifiedShaCache.delete(verified.safePath);
	const actualSha = createHash("sha256").update(data).digest("hex");
	if (verified.expectedSha && actualSha !== verified.expectedSha) {
		throw new NshHostError("INVALID_PATH", "PDF content changed during read");
	}
	setLruEntry(verifiedShaCache, verified.safePath, { ...stamp, sha256: actualSha }, VERIFIED_SHA_CACHE_LIMIT);
	return { data, safePath: verified.safePath, sha256: actualSha };
}

export async function readRecordPdf(ctx: NshHostContext, record: LiteratureRecord): Promise<Buffer> {
	return (await readRecordPdfWithPath(ctx, record)).data;
}

export { getPdfPageMetrics } from "./literature-pdf-metrics";
export { previewPage } from "./literature-pdf-render";
