import { constants, existsSync } from "node:fs";
import { lstat, mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "../../atomic-write";
import { droneDir } from "../../storage/drone-dir";
import { type LiteraturePreviewResult, type NshHostContext, NshHostError } from "../types";

const RENDER_CACHE_FORMAT_VERSION = 2;
const MAX_DISK_CACHE_BYTES = 10 * 1024 * 1024;
const MAX_DISK_CACHE_ENTRIES = 64;
const SAFE_KEY_RE = /^[a-f0-9]{64}-p\d+-[a-z0-9_-]{1,32}$/i;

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
		(rec.blocks === undefined || Array.isArray(rec.blocks))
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
			return isValidPreviewResult(parsed.result) ? parsed.result : undefined;
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
}

async function pruneDiskRenderCache(dir: string): Promise<void> {
	try {
		const entries = await readdir(dir);
		if (entries.length <= MAX_DISK_CACHE_ENTRIES) return;
		const stats = await Promise.all(
			entries.map(async (name) => {
				const full = join(dir, name);
				const info = await stat(full).catch(() => null);
				return { full, mtimeMs: info?.mtimeMs ?? 0 };
			}),
		);
		stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
		const toDelete = stats.slice(0, stats.length - MAX_DISK_CACHE_ENTRIES);
		await Promise.all(toDelete.map((entry) => rm(entry.full, { force: true }).catch(() => undefined)));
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
