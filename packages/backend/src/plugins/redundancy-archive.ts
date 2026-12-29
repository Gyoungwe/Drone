import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
} from "node:fs";
import { copyFile, mkdir, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { atomicWriteFileSync } from "../atomic-write";
import { assertNoSymlinkAncestors, isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";
import { NshHostError } from "../nsh-host/types";
import { auditRedundancy, type RedundancyClassification } from "./redundancy-auditor";

const ID_RE = /^dedup-\d{8}-\d{6}(?:-[a-z0-9]{1,8})?$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject path traversal, backslashes, and control characters
const BAD_RE = /(?:^|\/)\.\.(?:\/|$)|\\|[\u0000-\u001f\u007f]/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars in stored originalPath
const CTRL_RE = /[\u0000-\u001f\u007f]/u;
const VALID_CLS = new Set<RedundancyClassification>([
	"superseded_by_builtin",
	"duplicate_capability",
	"legacy_pack_bloat",
	"redundant_mcp",
	"user_authored_protected",
	"system_symlink_protected",
]);
const SAFE_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const ARCHIVE_LOCKS = new Map<string, Promise<unknown>>();
const stat = (p: string) => lstatSync(p, { throwIfNoEntry: false });
const fail = (c: string, m: string): never => {
	throw new NshHostError(c, m);
};
const save = (p: string, d: unknown) =>
	atomicWriteFileSync(p, `${JSON.stringify(d, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
const badRel = (r: string) =>
	!r || isAbsolute(r) || BAD_RE.test(r) || r.split("/").some((s) => !s || s === "." || isPrototypeKey(s));
const realNative = (p: string): Promise<string> => Promise.resolve((realpathSync.native ?? realpathSync)(p));

async function withArchiveLock<T>(archRoot: string, fn: () => Promise<T>): Promise<T> {
	const key = process.platform === "win32" ? archRoot.toLowerCase() : archRoot;
	const prev = ARCHIVE_LOCKS.get(key) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((res) => {
		release = res;
	});
	const chain = prev.then(() => gate);
	ARCHIVE_LOCKS.set(key, chain);
	await prev;
	try {
		return await fn();
	} finally {
		release();
		if (ARCHIVE_LOCKS.get(key) === chain) ARCHIVE_LOCKS.delete(key);
	}
}

export interface ArchiveManifestEntry {
	readonly id: string;
	readonly classification: RedundancyClassification;
	readonly originalPath: string;
	readonly archivedRelativePath: string;
	readonly sha256: string;
	readonly sizeBytes: number;
	readonly timestamp: string;
	readonly reason: { readonly zh: string; readonly en: string };
	readonly restoredAt?: string;
}
type Manifest = { schemaVersion: 1; archiveId: string; createdAt: string; entries: ArchiveManifestEntry[] };

export async function assertRealpathUnder(target: string, root: string): Promise<string> {
	await Promise.all([assertNoSymlinkAncestors(root), assertNoSymlinkAncestors(target)]);
	const [rr, rt] = await Promise.all([realNative(root), realNative(target)]);
	const rel = relative(rr, rt);
	return !rel || rel.startsWith("..") || isAbsolute(rel) ? fail("INVALID_PATH", `Escapes: ${target}`) : rt;
}
function readRegularNoFollow(filePath: string): Buffer {
	const fd = openSync(filePath, SAFE_READ_FLAGS);
	try {
		if (!fstatSync(fd).isFile()) fail("INVALID_PATH", `Refused non-regular file: ${filePath}`);
		return readFileSync(fd);
	} finally {
		closeSync(fd);
	}
}
function dirSha256(dir: string): string {
	const h = createHash("sha256");
	for (const r of readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()) {
		const [full, norm, st] = [join(dir, r), r.replaceAll("\\", "/"), lstatSync(join(dir, r))];
		if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile()))
			fail("INVALID_PATH", `Refused unsafe entry: ${norm}`);
		if (st.isFile() && st.nlink > 1) fail("INVALID_PATH", `Refused hardlink entry: ${norm}`);
		h.update(st.isDirectory() ? `D:${norm}\n` : `F:${norm}:${st.size}\n`);
		if (st.isFile()) h.update(readRegularNoFollow(full));
	}
	return h.digest("hex");
}
async function copyTreeNoFollow(src: string, dest: string): Promise<void> {
	await mkdir(dest, { recursive: true, mode: 0o700 });
	for (const n of readdirSync(src)) {
		const [s, d, st] = [join(src, n), join(dest, n), lstatSync(join(src, n))];
		if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile()))
			fail("INVALID_PATH", `Refused unsafe entry: ${n}`);
		await (st.isDirectory() ? copyTreeNoFollow(s, d) : copyFile(s, d, constants.COPYFILE_EXCL));
	}
}
async function removeTreeNoFollow(dir: string): Promise<void> {
	const rootSt = stat(dir);
	if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return;
	for (const n of readdirSync(dir)) {
		const [p, st] = [join(dir, n), lstatSync(join(dir, n))];
		if (st.isSymbolicLink() || !st.isDirectory()) await unlink(p);
		else await removeTreeNoFollow(p);
	}
	await rmdir(dir);
}
async function moveDir(
	src: string,
	dest: string,
	onDestCommitted?: () => void,
	onVerifiedDest?: () => void,
): Promise<{ readonly crossDevicePartialCleanupError?: unknown }> {
	await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
	try {
		await rename(src, dest);
		onDestCommitted?.();
		onVerifiedDest?.();
		return {};
	} catch (e) {
		if ((e as NodeJS.ErrnoException)?.code !== "EXDEV") throw e;
		const expectedHash = dirSha256(src);
		try {
			await copyTreeNoFollow(src, dest);
			if (dirSha256(dest) !== expectedHash) fail("INTEGRITY_MISMATCH", "Cross-device copy checksum mismatch");
		} catch (copyErr) {
			await removeTreeNoFollow(dest).catch(() => undefined);
			throw copyErr;
		}
		// Destination copy is SHA-256 verified: record it before removing source so a half-delete never loses manifest tracking.
		onDestCommitted?.();
		onVerifiedDest?.();
		try {
			await removeTreeNoFollow(src);
			return {};
		} catch (cleanupErr) {
			return { crossDevicePartialCleanupError: cleanupErr };
		}
	}
}
async function reserveUniqueArchiveDir(
	archRoot: string,
	timestamp: string,
): Promise<{ archiveId: string; archiveDir: string }> {
	const base = `dedup-${timestamp.replaceAll(/[-:]/gu, "").replace("T", "-").slice(0, 15)}`;
	for (let attempt = 0; attempt < 16; attempt += 1) {
		const archiveId = attempt === 0 ? base : `${base}-${randomBytes(4).toString("hex")}`;
		const archiveDir = join(archRoot, archiveId);
		try {
			await mkdir(archiveDir, { mode: 0o700 });
			return { archiveId, archiveDir };
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "EEXIST") continue;
			throw err;
		}
	}
	return fail("IO_ERROR", "Unable to reserve unique archive directory");
}
const hasOverlap = (rels: readonly string[]) =>
	rels.some((a, i) => rels.some((b, j) => i !== j && (a === b || a.startsWith(`${b}/`))));
function isEntryShape(e: unknown): e is ArchiveManifestEntry {
	if (!e || typeof e !== "object" || Array.isArray(e)) return false;
	const r = e as Record<string, unknown>;
	if (typeof r.id !== "string" || !r.id.trim() || typeof r.archivedRelativePath !== "string") return false;
	if (typeof r.originalPath !== "string" || !r.originalPath.trim() || CTRL_RE.test(r.originalPath))
		return false;
	if (typeof r.classification !== "string" || !VALID_CLS.has(r.classification as RedundancyClassification))
		return false;
	if (typeof r.timestamp !== "string" || !r.timestamp.trim()) return false;
	if (!r.reason || typeof r.reason !== "object" || Array.isArray(r.reason)) return false;
	const reason = r.reason as Record<string, unknown>;
	if (typeof reason.zh !== "string" || typeof reason.en !== "string") return false;
	if (typeof r.sha256 !== "string" || !SHA256_RE.test(r.sha256)) return false;
	return typeof r.sizeBytes === "number" && Number.isFinite(r.sizeBytes) && r.sizeBytes >= 0;
}
const samePath = (a: string, b: string) =>
	process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
const hasOrigTraversal = (p: string) => /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(p);

function isOriginalPathBoundToSkills(origPath: string, origRel: string, skillsRoot: string): boolean {
	if (!isAbsolute(origPath) || hasOrigTraversal(origPath)) return false;
	const resolvedOrig = resolve(origPath);
	if (samePath(resolvedOrig, resolve(skillsRoot, origRel))) return true;
	try {
		const realRoot = (realpathSync.native ?? realpathSync)(skillsRoot);
		return samePath(resolvedOrig, resolve(realRoot, origRel));
	} catch {
		return false;
	}
}

function isSafeEntryPath(e: ArchiveManifestEntry, skillsRoot?: string): boolean {
	if (BAD_RE.test(e.id) || isAbsolute(e.id) || !e.archivedRelativePath.startsWith("items/")) return false;
	const origRel = e.archivedRelativePath.slice(6);
	if (badRel(e.archivedRelativePath) || badRel(origRel)) return false;
	if (!isAbsolute(e.originalPath) || hasOrigTraversal(e.originalPath)) return false;
	return skillsRoot ? isOriginalPathBoundToSkills(e.originalPath, origRel, skillsRoot) : true;
}
function readManifest(dir: string, id: string, strictPaths = false, skillsRoot?: string): Manifest | null {
	const p = join(dir, "manifest.json");
	if (!stat(p)?.isFile() || stat(p)?.isSymbolicLink()) return null;
	try {
		const m = safeJsonParse<Manifest>(readRegularNoFollow(p).toString("utf8"));
		if (m.schemaVersion !== 1 || !Array.isArray(m.entries) || m.archiveId !== id) return null;
		const seenIds = new Set<string>();
		for (const e of m.entries) {
			if (!isEntryShape(e) || seenIds.has(e.id)) return null;
			if (strictPaths && !isSafeEntryPath(e, skillsRoot)) return null;
			seenIds.add(e.id);
		}
		return strictPaths && hasOverlap(m.entries.map((e) => e.archivedRelativePath.slice(6))) ? null : m;
	} catch {
		return null;
	}
}
function selectArchivableItems(agentDir: string, itemIds: readonly string[], cwd?: string) {
	const { archivableItems, protectedItems } = auditRedundancy(agentDir, cwd ? { cwd } : {});
	const arch = new Map(archivableItems.map((i) => [i.id, i]));
	const prot = new Set(protectedItems.flatMap((i) => [i.id, i.name, i.relativePath ?? ""]));
	const protRels = protectedItems.map((i) => i.relativePath).filter((r): r is string => Boolean(r));
	return [...new Set(itemIds)].map((id) => {
		if (typeof id !== "string" || !id.trim() || BAD_RE.test(id) || isAbsolute(id)) fail("INVALID_PATH", id);
		const stripped = id.replace(/^(?:skill|pack|mcp):/u, "");
		if (prot.has(id) || prot.has(stripped) || id.startsWith("protected:") || id.startsWith("symlink:"))
			fail("PROTECTED_ITEM", id);
		const it = arch.get(id);
		if (!it?.archivable || !it.relativePath || badRel(it.relativePath)) return fail("NOT_ARCHIVABLE", id);
		const rel = it.relativePath;
		if (protRels.some((p) => p === rel || p.startsWith(`${rel}/`))) return fail("PROTECTED_ITEM", id);
		return it;
	});
}
export async function archiveRedundant(
	agentDir: string,
	itemIds: readonly string[],
	opts?: { readonly cwd?: string },
) {
	if (!Array.isArray(itemIds) || !itemIds.length) fail("INVALID_ARGS", "itemIds required");
	const [skillsRoot, archRoot] = [resolve(agentDir, "skills"), resolve(agentDir, "drone", "archive")];
	await mkdir(archRoot, { recursive: true, mode: 0o700 });
	return withArchiveLock(archRoot, async () => {
		const selected = selectArchivableItems(agentDir, itemIds, opts?.cwd);
		if (hasOverlap(selected.map((i) => i.relativePath ?? ""))) fail("INVALID_ARGS", "Overlap");
		await Promise.all([assertNoSymlinkAncestors(skillsRoot), assertNoSymlinkAncestors(archRoot)]);
		const timestamp = new Date().toISOString();
		const plan: Array<[(typeof selected)[0], string, string, string]> = [];
		for (const it of selected) {
			const [rel, src] = [it.relativePath ?? "", resolve(skillsRoot, it.relativePath ?? "")];
			if (!stat(src)?.isDirectory() || stat(src)?.isSymbolicLink()) fail("INVALID_PATH", rel);
			await assertRealpathUnder(src, skillsRoot);
			plan.push([it, src, `items/${rel}`, dirSha256(src)]);
		}
		const { archiveId, archiveDir } = await reserveUniqueArchiveDir(archRoot, timestamp);
		const manifestPath = join(archiveDir, "manifest.json");
		const [moved, archived] = [[] as Array<[string, string]>, [] as ArchiveManifestEntry[]];
		try {
			for (const [it, src, rel, sha256] of plan) {
				const dest = resolve(archiveDir, rel);
				const entry: ArchiveManifestEntry = {
					id: it.id,
					classification: it.classification,
					originalPath: src,
					archivedRelativePath: rel,
					sha256,
					sizeBytes: it.sizeBytes,
					timestamp,
					reason: it.reason,
				};
				const res = await moveDir(
					src,
					dest,
					() => {
						moved.push([src, dest]);
					},
					() => {
						archived.push(entry);
						save(manifestPath, { schemaVersion: 1, archiveId, createdAt: timestamp, entries: archived });
					},
				);
				if (res.crossDevicePartialCleanupError) {
					fail(
						"PARTIAL_ARCHIVE_CLEANUP",
						`Archived safely to ${archiveId} (manifest saved), but source cleanup failed: ${String(res.crossDevicePartialCleanupError)}`,
					);
				}
			}
			save(manifestPath, { schemaVersion: 1, archiveId, createdAt: timestamp, entries: archived });
			const totalBytes = archived.reduce((s, e) => s + e.sizeBytes, 0);
			return { archiveId, archiveDir, manifestPath, archived, totalBytes };
		} catch (err) {
			if (err instanceof NshHostError && err.code === "PARTIAL_ARCHIVE_CLEANUP") throw err;
			const rollbackErrors: string[] = [];
			for (const [s, d] of moved.reverse()) {
				await moveDir(d, s).catch((re) => rollbackErrors.push(`${s}: ${String(re)}`));
			}
			if (rollbackErrors.length === 0) await removeTreeNoFollow(archiveDir).catch(() => undefined);
			else fail("ARCHIVE_ROLLBACK_FAILED", `Archive rollback incomplete: ${rollbackErrors.join("; ")}`);
			throw err;
		}
	});
}
export async function restoreArchive(agentDir: string, archiveId: string, itemIds?: readonly string[]) {
	if (typeof archiveId !== "string" || !ID_RE.test(archiveId)) fail("INVALID_ARGS", `Bad id: ${archiveId}`);
	if (itemIds !== undefined) {
		if (!Array.isArray(itemIds) || !itemIds.length) fail("INVALID_ARGS", "itemIds must be non-empty");
		for (const id of itemIds) {
			if (typeof id !== "string" || !id.trim() || BAD_RE.test(id) || isAbsolute(id)) fail("INVALID_PATH", id);
		}
	}
	const [skillsRoot, archRoot] = [resolve(agentDir, "skills"), resolve(agentDir, "drone", "archive")];
	return withArchiveLock(archRoot, async () => {
		const archiveDir = resolve(archRoot, archiveId);
		if (!stat(archiveDir)?.isDirectory()) fail("NOT_FOUND", `Archive not found: ${archiveId}`);
		await assertRealpathUnder(archiveDir, archRoot);
		const mf = readManifest(archiveDir, archiveId) ?? fail("CORRUPT_ARCHIVE", "Invalid manifest.json");
		const filter = itemIds?.length ? new Set(itemIds) : null;
		const pending = mf.entries.filter((e) => !e.restoredAt && (!filter || filter.has(e.id)));
		if (!pending.length || (filter && pending.length !== filter.size)) fail("NOT_FOUND", "Items missing");
		await mkdir(skillsRoot, { recursive: true, mode: 0o700 });
		await assertNoSymlinkAncestors(skillsRoot);
		const realSkillsRoot = await realNative(skillsRoot);
		const itemsRoot = join(archiveDir, "items");
		const plan: Array<[string, string, string]> = [];
		const origRels: string[] = [];
		for (const e of pending) {
			if (!isSafeEntryPath(e, skillsRoot)) fail("INVALID_PATH", e.id);
			const origRel = e.archivedRelativePath.slice(6);
			origRels.push(origRel);
			const [src, dest] = [resolve(archiveDir, e.archivedRelativePath), resolve(realSkillsRoot, origRel)];
			const relDest = relative(realSkillsRoot, dest);
			if (!relDest || relDest.startsWith("..") || isAbsolute(relDest)) fail("INVALID_PATH", e.id);
			if (!stat(src)?.isDirectory() || stat(src)?.isSymbolicLink()) fail("INVALID_PATH", e.id);
			await Promise.all([assertRealpathUnder(src, itemsRoot), assertNoSymlinkAncestors(dest)]);
			if (stat(dest)) fail("RESTORE_CONFLICT", `Target exists: ${origRel}`);
			if (dirSha256(src) !== e.sha256) fail("INTEGRITY_MISMATCH", `Checksum mismatch: ${e.id}`);
			plan.push([e.id, src, dest]);
		}
		if (hasOverlap(origRels)) fail("INVALID_PATH", "Overlapping archive restore targets");
		const moved: Array<[string, string]> = [];
		const restoredIds = new Set<string>();
		const restoredAt = new Date().toISOString();
		try {
			for (const [entryId, s, d] of plan) {
				const res = await moveDir(s, d, () => {
					moved.push([s, d]);
					restoredIds.add(entryId);
				});
				if (res.crossDevicePartialCleanupError) {
					const entries = mf.entries.map((e) => (restoredIds.has(e.id) ? { ...e, restoredAt } : e));
					save(join(archiveDir, "manifest.json"), { ...mf, entries });
					fail("PARTIAL_RESTORE", `Restored target but archive cleanup failed for ${d}`);
				}
			}
			const entries = mf.entries.map((e) => (restoredIds.has(e.id) ? { ...e, restoredAt } : e));
			save(join(archiveDir, "manifest.json"), { ...mf, entries });
			const remainingCount = entries.filter((e) => !e.restoredAt).length;
			return { archiveId, restored: entries.filter((e) => restoredIds.has(e.id)), remainingCount };
		} catch (err) {
			if (err instanceof NshHostError && err.code === "PARTIAL_RESTORE") throw err;
			const rollbackErrors: string[] = [];
			for (const [s, d] of moved.reverse())
				await moveDir(d, s).catch((re) => rollbackErrors.push(`${d}: ${String(re)}`));
			if (rollbackErrors.length > 0)
				fail(
					"RESTORE_ROLLBACK_FAILED",
					`Restore failed and rollback incomplete: ${rollbackErrors.join("; ")}`,
				);
			throw err;
		}
	});
}
export async function listArchives(agentDir: string) {
	const [skillsRoot, root] = [resolve(agentDir, "skills"), resolve(agentDir, "drone", "archive")];
	if (!stat(root)?.isDirectory() || stat(root)?.isSymbolicLink()) return [];
	const rows = [];
	for (const n of readdirSync(root).sort().reverse()) {
		const m = ID_RE.test(n) ? readManifest(join(root, n), n, true, skillsRoot) : null;
		if (!m) continue;
		const remainingCount = m.entries.filter((e) => !e.restoredAt).length;
		const totalBytes = m.entries.reduce((s, e) => s + e.sizeBytes, 0);
		rows.push({ ...m, entryCount: m.entries.length, remainingCount, totalBytes });
	}
	return rows;
}
