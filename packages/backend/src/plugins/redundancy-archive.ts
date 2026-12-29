import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { atomicWriteFileSync } from "../atomic-write";
import { assertNoSymlinkAncestors, isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";
import { NshHostError } from "../nsh-host/types";
import { auditRedundancy, type RedundancyClassification } from "./redundancy-auditor";

const ID_RE = /^dedup-\d{8}-\d{6}(?:-[a-z0-9]{1,8})?$/u;
const BAD_RE = /(?:^|\/)\.\.(?:\/|$)|\\|\0/u;
const stat = (p: string) => lstatSync(p, { throwIfNoEntry: false });
const fail = (c: string, m: string): never => {
	throw new NshHostError(c, m);
};
const save = (p: string, d: unknown) =>
	atomicWriteFileSync(p, `${JSON.stringify(d, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
const badRel = (r: string) =>
	!r || isAbsolute(r) || BAD_RE.test(r) || r.split("/").some((s) => !s || s === "." || isPrototypeKey(s));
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
	const [rr, rt] = await Promise.all([realpath(root), realpath(target)]);
	const rel = relative(rr, rt);
	return !rel || rel.startsWith("..") || isAbsolute(rel) ? fail("INVALID_PATH", `Escapes: ${target}`) : rt;
}
function dirSha256(dir: string): string {
	const h = createHash("sha256");
	for (const r of readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()) {
		const [full, norm, st] = [join(dir, r), r.replaceAll("\\", "/"), lstatSync(join(dir, r))];
		if (st.isSymbolicLink()) fail("INVALID_PATH", `Refused symlink: ${norm}`);
		h.update(st.isDirectory() ? `D:${norm}\n` : `F:${norm}:${st.size}\n`);
		if (st.isFile()) h.update(readFileSync(full));
	}
	return h.digest("hex");
}
async function moveDir(src: string, dest: string): Promise<void> {
	await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
	try {
		await rename(src, dest);
	} catch (e) {
		if ((e as NodeJS.ErrnoException)?.code !== "EXDEV") throw e;
		await mkdir(dest, { recursive: true, mode: 0o700 });
		for (const n of readdirSync(src)) {
			const [s, d, st] = [join(src, n), join(dest, n), lstatSync(join(src, n))];
			if (st.isSymbolicLink()) fail("INVALID_PATH", `Refused symlink: ${n}`);
			await (st.isDirectory() ? moveDir(s, d) : copyFile(s, d).then(() => unlink(s)));
		}
		await rmdir(src);
	}
}
function readManifest(dir: string, id: string): Manifest | null {
	const p = join(dir, "manifest.json");
	if (!stat(p)?.isFile() || stat(p)?.isSymbolicLink()) return null;
	try {
		const m = safeJsonParse<Manifest>(readFileSync(p, "utf8"));
		return m.schemaVersion === 1 && Array.isArray(m.entries) && m.archiveId === id ? m : null;
	} catch {
		return null;
	}
}
export async function archiveRedundant(agentDir: string, itemIds: readonly string[]) {
	if (!Array.isArray(itemIds) || !itemIds.length) fail("INVALID_ARGS", "itemIds required");
	const { archivableItems, protectedItems } = auditRedundancy(agentDir);
	const arch = new Map(archivableItems.map((i) => [i.id, i]));
	const prot = new Set(protectedItems.flatMap((i) => [i.id, i.name, i.relativePath ?? ""]));
	const selected = [...new Set(itemIds)].map((id) => {
		if (typeof id !== "string" || !id.trim() || BAD_RE.test(id) || isAbsolute(id)) fail("INVALID_PATH", id);
		if (prot.has(id) || id.startsWith("protected:") || id.startsWith("symlink:")) fail("PROTECTED_ITEM", id);
		const it = arch.get(id);
		return it?.archivable && it.relativePath && !badRel(it.relativePath) ? it : fail("NOT_ARCHIVABLE", id);
	});
	const rels = selected.map((i) => i.relativePath ?? "");
	if (rels.some((a) => rels.some((b) => b !== a && a.startsWith(`${b}/`)))) fail("INVALID_ARGS", "Overlap");
	const [skillsRoot, archRoot] = [resolve(agentDir, "skills"), resolve(agentDir, "drone", "archive")];
	await mkdir(archRoot, { recursive: true, mode: 0o700 });
	await Promise.all([assertNoSymlinkAncestors(skillsRoot), assertNoSymlinkAncestors(archRoot)]);
	const timestamp = new Date().toISOString();
	const base = `dedup-${timestamp.replaceAll(/[-:]/gu, "").replace("T", "-").slice(0, 15)}`;
	const archiveId = stat(join(archRoot, base)) ? `${base}-${randomBytes(2).toString("hex")}` : base;
	const archiveDir = join(archRoot, archiveId);
	const plan: Array<[(typeof selected)[0], string, string, string]> = [];
	for (const it of selected) {
		const [rel, src] = [it.relativePath ?? "", resolve(skillsRoot, it.relativePath ?? "")];
		if (!stat(src)?.isDirectory() || stat(src)?.isSymbolicLink()) fail("INVALID_PATH", rel);
		await assertRealpathUnder(src, skillsRoot);
		plan.push([it, src, `items/${rel}`, dirSha256(src)]);
	}
	const [moved, archived] = [[] as Array<[string, string]>, [] as ArchiveManifestEntry[]];
	try {
		for (const [it, src, rel, sha256] of plan) {
			await moveDir(src, resolve(archiveDir, rel));
			moved.push([src, resolve(archiveDir, rel)]);
			const { id, classification, sizeBytes, reason } = it;
			const loc = { originalPath: src, archivedRelativePath: rel, sha256, timestamp };
			archived.push({ id, classification, sizeBytes, reason, ...loc });
		}
		const manifestPath = join(archiveDir, "manifest.json");
		save(manifestPath, { schemaVersion: 1, archiveId, createdAt: timestamp, entries: archived });
		const totalBytes = archived.reduce((s, e) => s + e.sizeBytes, 0);
		return { archiveId, archiveDir, manifestPath, archived, totalBytes };
	} catch (err) {
		for (const [s, d] of moved.reverse()) await moveDir(d, s).catch(() => undefined);
		throw err;
	}
}
export async function restoreArchive(agentDir: string, archiveId: string, itemIds?: readonly string[]) {
	if (typeof archiveId !== "string" || !ID_RE.test(archiveId)) fail("INVALID_ARGS", `Bad id: ${archiveId}`);
	const [skillsRoot, archRoot] = [resolve(agentDir, "skills"), resolve(agentDir, "drone", "archive")];
	const archiveDir = resolve(archRoot, archiveId);
	if (!stat(archiveDir)?.isDirectory()) fail("NOT_FOUND", `Archive not found: ${archiveId}`);
	await assertRealpathUnder(archiveDir, archRoot);
	const mf = readManifest(archiveDir, archiveId) ?? fail("CORRUPT_ARCHIVE", "Invalid manifest.json");
	const filter = itemIds?.length ? new Set(itemIds) : null;
	const pending = mf.entries.filter((e) => !e.restoredAt && (!filter || filter.has(e.id)));
	if (!pending.length || (filter && pending.length !== filter.size)) fail("NOT_FOUND", "Items missing");
	await mkdir(skillsRoot, { recursive: true, mode: 0o700 });
	await assertNoSymlinkAncestors(skillsRoot);
	const plan: Array<[string, string, string]> = [];
	for (const e of pending) {
		const origRel = e.archivedRelativePath.replace(/^items\//u, "");
		if (badRel(e.archivedRelativePath) || badRel(origRel)) fail("INVALID_PATH", e.id);
		const [src, dest] = [resolve(archiveDir, e.archivedRelativePath), resolve(skillsRoot, origRel)];
		await Promise.all([assertRealpathUnder(src, archiveDir), assertNoSymlinkAncestors(dest)]);
		if (stat(dest)) fail("RESTORE_CONFLICT", `Target exists: ${origRel}`);
		if (dirSha256(src) !== e.sha256) fail("INTEGRITY_MISMATCH", `Checksum mismatch: ${e.id}`);
		plan.push([e.id, src, dest]);
	}
	for (const [, s, d] of plan) await moveDir(s, d);
	const [restoredAt, ids] = [new Date().toISOString(), new Set(plan.map((p) => p[0]))];
	const entries = mf.entries.map((e) => (ids.has(e.id) ? { ...e, restoredAt } : e));
	save(join(archiveDir, "manifest.json"), { ...mf, entries });
	const remainingCount = entries.filter((e) => !e.restoredAt).length;
	return { archiveId, restored: entries.filter((e) => ids.has(e.id)), remainingCount };
}
export async function listArchives(agentDir: string) {
	const root = resolve(agentDir, "drone", "archive");
	if (!stat(root)?.isDirectory() || stat(root)?.isSymbolicLink()) return [];
	const rows = [];
	for (const n of readdirSync(root).sort().reverse()) {
		const m = ID_RE.test(n) ? readManifest(join(root, n), n) : null;
		if (!m) continue;
		const remainingCount = m.entries.filter((e) => !e.restoredAt).length;
		const totalBytes = m.entries.reduce((s, e) => s + e.sizeBytes, 0);
		rows.push({ ...m, entryCount: m.entries.length, remainingCount, totalBytes });
	}
	return rows;
}
