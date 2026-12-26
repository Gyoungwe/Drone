import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { mkdir, readdir, unlink } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { atomicWriteFile } from "@gyoungwe/drone-contracts/atomic-write";
import type { SlideRevisionManifest, SlideRevisionSummary } from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError } from "../types";
import { assertNoSymlinkAncestors, isWithinDirectory } from "./settings-guards";
import { safeJsonParse } from "./skills-fetch";
import { hasControlChars } from "./skills-security";

export const HISTORY_DIR_NAME = ".drone-history";
export const MAX_HISTORY_REVISIONS = 50;
export const MAX_HISTORY_BYTES = 50 * 1024 * 1024;
export const MAX_HISTORY_OBJECT_BYTES = 8 * 1024 * 1024;

const SAFE_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
const SHA256_RE = /^[a-f0-9]{64}$/u;
const REV_ID_RE = /^r\d{4,}$/u;
const deckWriteQueues = new Map<string, Promise<void>>();

export interface StoredRevisionRecord {
	readonly version: 1;
	readonly summary: SlideRevisionSummary;
	readonly files: Readonly<Record<string, string>>;
}

export interface HistoryGcLimits {
	readonly maxRevisions?: number;
	readonly maxHistoryBytes?: number;
}

function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
}

export function sha256Buffer(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

export async function withDeckWriteLock<T>(deckKey: string, fn: () => Promise<T>): Promise<T> {
	const key = resolve(deckKey);
	const prev = deckWriteQueues.get(key) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const tail = prev.then(() => gate);
	deckWriteQueues.set(key, tail);
	await prev;
	try {
		return await fn();
	} finally {
		release();
		if (deckWriteQueues.get(key) === tail) deckWriteQueues.delete(key);
	}
}

export async function assertHistorySubpath(deckDir: string, ...segments: string[]): Promise<string> {
	const root = resolve(deckDir);
	await assertNoSymlinkAncestors(root);
	const histRoot = resolve(root, HISTORY_DIR_NAME);
	for (const seg of segments) {
		if (
			!seg ||
			seg === "." ||
			seg === ".." ||
			seg.includes("/") ||
			seg.includes("\\") ||
			hasControlChars(seg)
		) {
			fail("INVALID_PATH", `Invalid history path segment: ${seg}`);
		}
	}
	const target = resolve(histRoot, ...segments);
	if (!isWithinDirectory(target, histRoot)) {
		fail("INVALID_PATH", "History path escapes .drone-history");
	}
	await assertNoSymlinkAncestors(target);
	return target;
}

export function readRegularNoFollowStrict(filePath: string, maxBytes: number): Buffer {
	const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) {
		fail("INVALID_PATH", `Refused symlink or non-file: ${filePath}`);
	}
	if (st.size > maxBytes) fail("FILE_TOO_LARGE", `File exceeds ${maxBytes} bytes`);
	const fd = fs.openSync(filePath, SAFE_READ_FLAGS);
	try {
		const fst = fs.fstatSync(fd);
		if (!fst.isFile() || fst.size > maxBytes) fail("FILE_TOO_LARGE", `File invalid: ${filePath}`);
		return fs.readFileSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

export async function writeVerifiedFile(filePath: string, content: string | Buffer): Promise<void> {
	await assertNoSymlinkAncestors(dirname(filePath));
	const expected = typeof content === "string" ? Buffer.from(content, "utf8") : content;
	await atomicWriteFile(filePath, expected, { mode: 0o600, dirMode: 0o700 });
	const actual = readRegularNoFollowStrict(filePath, Math.max(expected.byteLength, 1));
	if (!actual.equals(expected)) {
		fail("WRITE_VERIFY_FAILED", `Write verification failed for ${filePath}`);
	}
}

export async function writeContentObject(deckDir: string, content: Buffer): Promise<string> {
	if (content.byteLength > MAX_HISTORY_OBJECT_BYTES) {
		fail("FILE_TOO_LARGE", `History object exceeds ${MAX_HISTORY_OBJECT_BYTES} bytes`);
	}
	const hash = sha256Buffer(content);
	const bucket = hash.slice(0, 2);
	const objPath = await assertHistorySubpath(deckDir, "objects", bucket, `${hash}.gz`);
	const existing = fs.lstatSync(objPath, { throwIfNoEntry: false });
	if (existing) {
		if (existing.isSymbolicLink() || !existing.isFile()) {
			fail("INVALID_PATH", "Refused symlink at history object");
		}
		return hash;
	}
	const gz = gzipSync(content, { level: 6 });
	await writeVerifiedFile(objPath, gz);
	return hash;
}

export async function readContentObject(deckDir: string, hash: string): Promise<Buffer> {
	if (!SHA256_RE.test(hash)) fail("INVALID_ARGS", `Invalid object hash: ${hash}`);
	const objPath = await assertHistorySubpath(deckDir, "objects", hash.slice(0, 2), `${hash}.gz`);
	const gz = readRegularNoFollowStrict(objPath, MAX_HISTORY_OBJECT_BYTES);
	const raw = gunzipSync(gz, { maxOutputLength: MAX_HISTORY_OBJECT_BYTES });
	if (sha256Buffer(raw) !== hash) {
		fail("HISTORY_CORRUPT", `History object checksum mismatch for ${hash}`);
	}
	return raw;
}

export async function readManifestFile(deckDir: string): Promise<SlideRevisionManifest | null> {
	const path = await assertHistorySubpath(deckDir, "manifest.json");
	if (!fs.existsSync(path)) return null;
	const raw = readRegularNoFollowStrict(path, 2 * 1024 * 1024).toString("utf8");
	const parsed = safeJsonParse<Partial<SlideRevisionManifest>>(raw);
	if (parsed?.version !== 1 || typeof parsed.headRevId !== "string" || !Array.isArray(parsed.revisions)) {
		fail("HISTORY_CORRUPT", "Invalid .drone-history/manifest.json structure");
	}
	return parsed as SlideRevisionManifest;
}

export async function writeManifestFile(deckDir: string, manifest: SlideRevisionManifest): Promise<void> {
	const path = await assertHistorySubpath(deckDir, "manifest.json");
	const payload = `${JSON.stringify(manifest, null, "\t")}\n`;
	await writeVerifiedFile(path, payload);
}

export async function readRevisionRecord(deckDir: string, revId: string): Promise<StoredRevisionRecord> {
	if (!REV_ID_RE.test(revId)) fail("INVALID_ARGS", `Invalid revision id: ${revId}`);
	const path = await assertHistorySubpath(deckDir, "revisions", `${revId}.json`);
	if (!fs.existsSync(path)) fail("NOT_FOUND", `Revision not found: ${revId}`);
	const raw = readRegularNoFollowStrict(path, 2 * 1024 * 1024).toString("utf8");
	const parsed = safeJsonParse<Partial<StoredRevisionRecord>>(raw);
	if (parsed?.version !== 1 || !parsed.summary || !parsed.files || typeof parsed.files !== "object") {
		fail("HISTORY_CORRUPT", `Invalid revision file: ${revId}`);
	}
	return parsed as StoredRevisionRecord;
}

export async function writeRevisionRecord(deckDir: string, record: StoredRevisionRecord): Promise<void> {
	if (!REV_ID_RE.test(record.summary.revId)) fail("INVALID_ARGS", `Invalid revId: ${record.summary.revId}`);
	const path = await assertHistorySubpath(deckDir, "revisions", `${record.summary.revId}.json`);
	await writeVerifiedFile(path, `${JSON.stringify(record, null, "\t")}\n`);
}

async function listSubdirFiles(dir: string, exts: readonly string[]): Promise<string[]> {
	if (!fs.existsSync(dir)) return [];
	await assertNoSymlinkAncestors(dir);
	const st = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
	const out: string[] = [];
	for (const e of await readdir(dir, { withFileTypes: true })) {
		if (e.name.startsWith(".") || e.isSymbolicLink() || !e.isFile()) continue;
		if (!exts.includes(extname(e.name).toLowerCase())) continue;
		out.push(e.name);
	}
	return out.sort();
}

export async function materializeLegacySvgOutput(deckDir: string): Promise<void> {
	const svgOutDir = join(deckDir, "svg_output");
	const existing = await listSubdirFiles(svgOutDir, [".svg"]);
	if (existing.length > 0) return;
	const finalSvgs = await listSubdirFiles(join(deckDir, "svg_final"), [".svg"]);
	const sourceDir = finalSvgs.length > 0 ? join(deckDir, "svg_final") : deckDir;
	const sourceNames =
		finalSvgs.length > 0
			? finalSvgs
			: (await listSubdirFiles(deckDir, [".svg"])).filter((n) => n.startsWith("slide_"));
	if (sourceNames.length === 0) return;
	await assertNoSymlinkAncestors(svgOutDir);
	await mkdir(svgOutDir, { recursive: true, mode: 0o700 });
	for (const name of sourceNames) {
		const buf = readRegularNoFollowStrict(join(sourceDir, name), MAX_HISTORY_OBJECT_BYTES);
		await writeVerifiedFile(join(svgOutDir, name), buf);
	}
}

export async function captureWorkspaceFiles(deckDir: string): Promise<Map<string, Buffer>> {
	const files = new Map<string, Buffer>();
	const svgDir = join(deckDir, "svg_output");
	for (const name of await listSubdirFiles(svgDir, [".svg"])) {
		files.set(`svg_output/${name}`, readRegularNoFollowStrict(join(svgDir, name), MAX_HISTORY_OBJECT_BYTES));
	}
	const notesDir = join(deckDir, "notes");
	for (const name of await listSubdirFiles(notesDir, [".md", ".txt"])) {
		files.set(`notes/${name}`, readRegularNoFollowStrict(join(notesDir, name), MAX_HISTORY_OBJECT_BYTES));
	}
	return files;
}

export async function applyWorkspaceFiles(
	deckDir: string,
	targetFiles: ReadonlyMap<string, Buffer>,
	scope: "deck" | "slide",
	slideStem?: string,
): Promise<void> {
	const svgDir = join(deckDir, "svg_output");
	const notesDir = join(deckDir, "notes");
	await assertNoSymlinkAncestors(deckDir);
	await mkdir(svgDir, { recursive: true, mode: 0o700 });
	if (scope === "deck") {
		const curSvgs = await listSubdirFiles(svgDir, [".svg"]);
		for (const name of curSvgs) {
			if (!targetFiles.has(`svg_output/${name}`)) await unlink(join(svgDir, name));
		}
		const curNotes = await listSubdirFiles(notesDir, [".md", ".txt"]);
		for (const name of curNotes) {
			if (!targetFiles.has(`notes/${name}`)) await unlink(join(notesDir, name));
		}
		for (const [rel, buf] of targetFiles) {
			const dest = resolve(deckDir, rel);
			if (!isWithinDirectory(dest, deckDir)) fail("INVALID_PATH", `Unsafe workspace path: ${rel}`);
			await writeVerifiedFile(dest, buf);
		}
		return;
	}
	if (!slideStem) fail("INVALID_ARGS", "slideStem is required for slide-scoped restore");
	const svgRel = `svg_output/${slideStem}.svg`;
	const svgDest = resolve(deckDir, svgRel);
	if (!isWithinDirectory(svgDest, deckDir)) fail("INVALID_PATH", `Unsafe workspace path: ${svgRel}`);
	const svgBuf = targetFiles.get(svgRel);
	if (!svgBuf) fail("NOT_FOUND", `Slide ${slideStem} does not exist in target revision`);
	await writeVerifiedFile(svgDest, svgBuf);
	for (const ext of [".md", ".txt"] as const) {
		const noteRel = `notes/${slideStem}${ext}`;
		const noteDest = resolve(deckDir, noteRel);
		if (!isWithinDirectory(noteDest, deckDir)) fail("INVALID_PATH", `Unsafe workspace path: ${noteRel}`);
		const noteBuf = targetFiles.get(noteRel);
		if (noteBuf) {
			await mkdir(notesDir, { recursive: true, mode: 0o700 });
			await writeVerifiedFile(noteDest, noteBuf);
		} else if (fs.existsSync(noteDest)) {
			await unlink(noteDest).catch(() => undefined);
		}
	}
}

async function computeHistoryBytes(deckDir: string): Promise<number> {
	const histRoot = await assertHistorySubpath(deckDir);
	let total = 0;
	const walk = async (dir: string) => {
		if (!fs.existsSync(dir)) return;
		for (const e of await readdir(dir, { withFileTypes: true })) {
			if (e.isSymbolicLink()) continue;
			const full = join(dir, e.name);
			if (e.isDirectory()) await walk(full);
			else if (e.isFile()) total += fs.lstatSync(full).size;
		}
	};
	await walk(histRoot);
	return total;
}

async function indexRevisionObjects(
	deckDir: string,
	revisions: readonly SlideRevisionSummary[],
): Promise<{
	revHashes: Map<string, Set<string>>;
	refCount: Map<string, number>;
}> {
	const revHashes = new Map<string, Set<string>>();
	const refCount = new Map<string, number>();
	for (const rev of revisions) {
		const rec = await readRevisionRecord(deckDir, rev.revId).catch(() => null);
		const hashes = new Set(rec ? Object.values(rec.files) : []);
		revHashes.set(rev.revId, hashes);
		for (const h of hashes) refCount.set(h, (refCount.get(h) ?? 0) + 1);
	}
	return { revHashes, refCount };
}

export async function runHistoryGc(
	deckDir: string,
	manifest: SlideRevisionManifest,
	limits: HistoryGcLimits = {},
): Promise<SlideRevisionManifest> {
	const maxRevs = limits.maxRevisions ?? MAX_HISTORY_REVISIONS;
	const maxBytes = limits.maxHistoryBytes ?? MAX_HISTORY_BYTES;
	const protectedIds = new Set<string>([
		"r0001",
		manifest.headRevId,
		manifest.undoCursorRevId,
		...manifest.redoStack,
	]);
	for (const rev of manifest.revisions) {
		if (rev.checkpointLabel) protectedIds.add(rev.revId);
	}
	const kept = [...manifest.revisions];
	let totalBytes = await computeHistoryBytes(deckDir);
	if (kept.length <= maxRevs && totalBytes <= maxBytes) return manifest;
	const { revHashes, refCount } = await indexRevisionObjects(deckDir, kept);
	let removedAny = false;
	while (kept.length > maxRevs || totalBytes > maxBytes) {
		const evictIdx = kept.findIndex((r) => !protectedIds.has(r.revId));
		if (evictIdx < 0) break;
		const [evicted] = kept.splice(evictIdx, 1);
		if (!evicted) break;
		const revPath = await assertHistorySubpath(deckDir, "revisions", `${evicted.revId}.json`);
		const revSize = fs.lstatSync(revPath, { throwIfNoEntry: false })?.size ?? 0;
		await unlink(revPath).catch(() => undefined);
		totalBytes = Math.max(0, totalBytes - revSize);
		removedAny = true;
		for (const hash of revHashes.get(evicted.revId) ?? []) {
			const nextCount = (refCount.get(hash) ?? 1) - 1;
			if (nextCount <= 0) {
				refCount.delete(hash);
				const objPath = await assertHistorySubpath(deckDir, "objects", hash.slice(0, 2), `${hash}.gz`);
				const objSize = fs.lstatSync(objPath, { throwIfNoEntry: false })?.size ?? 0;
				await unlink(objPath).catch(() => undefined);
				totalBytes = Math.max(0, totalBytes - objSize);
			} else {
				refCount.set(hash, nextCount);
			}
		}
	}
	return removedAny ? { ...manifest, revisions: kept } : manifest;
}
