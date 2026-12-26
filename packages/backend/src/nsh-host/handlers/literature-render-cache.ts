import { constants, existsSync } from "node:fs";
import { lstat, mkdir, open, readdir, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "../../atomic-write";
import { droneDir } from "../../storage/drone-dir";
import { type LiteraturePreviewResult, type NshHostContext, NshHostError } from "../types";

const RENDER_CACHE_FORMAT_VERSION = 3;
const MAX_DISK_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_DISK_CACHE_ENTRIES = 64;
const MAX_DISK_CACHE_TOTAL_BYTES = 128 * 1024 * 1024;
const SAFE_KEY_RE = /^[a-f0-9]{64}-p\d+-[a-z0-9_-]{1,32}$/i;
const VALID_BLOCK_KINDS = new Set(["heading", "paragraph", "code", "list", "caption", "figure"]);
const SAFE_FIGURE_IMAGE_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

async function assertSafePaths(paths: readonly string[]): Promise<void> {
	for (const p of paths) {
		const info = await lstat(p).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return null;
		});
		if (info?.isSymbolicLink()) throw new NshHostError("INVALID_PATH", "Symbolic links are not allowed");
	}
}

export function renderCacheDir(ctx: Pick<NshHostContext, "agentDir">): string {
	return join(droneDir(ctx.agentDir), "nsh", "literature-files", "render-cache");
}

function cacheAncestors(ctx: Pick<NshHostContext, "agentDir">): string[] {
	const dDir = droneDir(ctx.agentDir);
	const filesDir = join(dDir, "nsh", "literature-files");
	return [dDir, join(dDir, "nsh"), filesDir, renderCacheDir(ctx)];
}

function buildDiskCacheFilename(sha256: string, pageNumber: number, tierKey: string): string | null {
	const name = `${sha256.toLowerCase()}-p${pageNumber}-${tierKey}`;
	return SAFE_KEY_RE.test(name) ? `${name}.json` : null;
}

function isValidRefinedBlock(item: unknown): boolean {
	if (!item || typeof item !== "object" || Array.isArray(item)) return false;
	const b = item as Record<string, unknown>;
	if (typeof b.kind !== "string" || !VALID_BLOCK_KINDS.has(b.kind)) return false;
	if (b.text !== undefined && typeof b.text !== "string") return false;
	if (
		b.level !== undefined &&
		(typeof b.level !== "number" || !Number.isSafeInteger(b.level) || b.level < 1 || b.level > 6)
	) {
		return false;
	}
	if (
		b.imageUrl !== undefined &&
		(typeof b.imageUrl !== "string" || !SAFE_FIGURE_IMAGE_URL_RE.test(b.imageUrl))
	) {
		return false;
	}
	if (b.width !== undefined && (typeof b.width !== "number" || !Number.isFinite(b.width) || b.width <= 0)) {
		return false;
	}
	if (
		b.height !== undefined &&
		(typeof b.height !== "number" || !Number.isFinite(b.height) || b.height <= 0)
	) {
		return false;
	}
	return true;
}

function isValidPreviewResult(value: unknown): value is LiteraturePreviewResult {
	if (!value || typeof value !== "object") return false;
	const rec = value as Record<string, unknown>;
	return (
		typeof rec.html === "string" &&
		typeof rec.pages === "number" &&
		Number.isSafeInteger(rec.pages) &&
		rec.pages > 0 &&
		typeof rec.pageCount === "number" &&
		Number.isSafeInteger(rec.pageCount) &&
		rec.pageCount > 0 &&
		(rec.text === undefined || typeof rec.text === "string") &&
		(rec.blocks === undefined || (Array.isArray(rec.blocks) && rec.blocks.every(isValidRefinedBlock)))
	);
}

export async function readDiskRenderCache(
	ctx: Pick<NshHostContext, "agentDir">,
	sha256: string,
	pageNumber: number,
	tierKey: string,
): Promise<LiteraturePreviewResult | undefined> {
	const filename = buildDiskCacheFilename(sha256, pageNumber, tierKey);
	if (!filename) return undefined;
	const file = join(renderCacheDir(ctx), filename);
	if (!existsSync(file)) return undefined;
	try {
		await assertSafePaths([...cacheAncestors(ctx), file]);
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		const handle = await open(file, flags);
		try {
			const info = await handle.stat();
			if (!info.isFile() || info.size < 1 || info.size > MAX_DISK_CACHE_BYTES) return undefined;
			const parsed = JSON.parse(await handle.readFile("utf8")) as {
				formatVersion?: unknown;
				result?: unknown;
			};
			if (parsed.formatVersion !== RENDER_CACHE_FORMAT_VERSION) return undefined;
			if (!isValidPreviewResult(parsed.result)) return undefined;
			const now = new Date();
			void utimes(file, now, now).catch(() => undefined);
			return parsed.result;
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
}

export async function pruneDiskRenderCache(
	dir: string,
	limits: { maxEntries?: number; maxTotalBytes?: number } = {},
): Promise<void> {
	const maxEntries = limits.maxEntries ?? MAX_DISK_CACHE_ENTRIES;
	const maxTotalBytes = limits.maxTotalBytes ?? MAX_DISK_CACHE_TOTAL_BYTES;
	try {
		const entries = (await readdir(dir)).filter((name) => name.endsWith(".json"));
		if (!entries.length) return;
		const stats = (
			await Promise.all(
				entries.map(async (name) => {
					const full = join(dir, name);
					const info = await lstat(full).catch(() => null);
					if (!info || info.isSymbolicLink() || !info.isFile()) return null;
					return { full, mtimeMs: info.mtimeMs, size: info.size };
				}),
			)
		).filter((entry): entry is { full: string; mtimeMs: number; size: number } => entry !== null);
		let totalBytes = stats.reduce((sum, entry) => sum + entry.size, 0);
		if (stats.length <= maxEntries && totalBytes <= maxTotalBytes) return;
		stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
		const toDelete: string[] = [];
		let remaining = stats.length;
		for (const entry of stats) {
			if (remaining <= maxEntries && totalBytes <= maxTotalBytes) break;
			toDelete.push(entry.full);
			remaining -= 1;
			totalBytes -= entry.size;
		}
		await Promise.all(toDelete.map((full) => rm(full, { force: true }).catch(() => undefined)));
	} catch {
		// Best-effort cache pruning
	}
}

export async function writeDiskRenderCache(
	ctx: Pick<NshHostContext, "agentDir">,
	sha256: string,
	pageNumber: number,
	tierKey: string,
	result: LiteraturePreviewResult,
): Promise<void> {
	const filename = buildDiskCacheFilename(sha256, pageNumber, tierKey);
	if (!filename) return;
	const dir = renderCacheDir(ctx);
	const file = join(dir, filename);
	try {
		await assertSafePaths([...cacheAncestors(ctx), file]);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const payload = JSON.stringify({ formatVersion: RENDER_CACHE_FORMAT_VERSION, result });
		if (Buffer.byteLength(payload) > MAX_DISK_CACHE_BYTES) return;
		await atomicWriteFile(file, payload, { mode: 0o600 });
		await pruneDiskRenderCache(dir);
	} catch {
		// Skip disk cache write if managed directory is unsafe or unwritable
	}
}

export async function removeDiskRenderCacheForSha(
	ctx: Pick<NshHostContext, "agentDir">,
	sha256: string,
): Promise<void> {
	const dir = renderCacheDir(ctx);
	if (!existsSync(dir)) return;
	try {
		await assertSafePaths(cacheAncestors(ctx));
		const prefix = `${sha256.toLowerCase()}-p`;
		const entries = await readdir(dir);
		await Promise.all(
			entries
				.filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
				.map((name) => rm(join(dir, name), { force: true }).catch(() => undefined)),
		);
	} catch {
		// Best-effort cleanup
	}
}
