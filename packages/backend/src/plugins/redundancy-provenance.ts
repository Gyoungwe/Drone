import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";
import { DRONE_SOURCE_LOCK_FILENAME } from "../nsh-host/handlers/skills-security";
import type { ComponentOwnersTable } from "./component-owners";
import type { InstalledPluginRecord } from "./registry";
import { loadBundledScienceSkills } from "./science-bundled-source";
import { isStrictlyInsideDir } from "./science-local-source";

const MAX_LOCK_BYTES = 256 * 1024;
const MAX_PACK_META_BYTES = 64 * 1024;
const MAX_SKILL_MD_BYTES = 1024 * 1024;
const MAX_LEAF_DEPTH = 8;
const MAX_LEAF_FILES = 512;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/iu;
const SAFE_REL_FILE_RE = /^[A-Za-z0-9._/-]+$/u;
const realpathNative = (p: string): string => (realpathSync.native ?? realpathSync)(p);

const sha256Buffer = (buf: Buffer | Uint8Array): string => createHash("sha256").update(buf).digest("hex");

export type SkillFileHashMap = ReadonlyMap<string, string>;

export function sha256RegularFileSync(filePath: string, maxBytes = MAX_SKILL_MD_BYTES): string | null {
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
	try {
		return sha256Buffer(readFileSync(filePath));
	} catch {
		return null;
	}
}

/** Verifies `skillsRoot/<name>/SKILL.md` is a real, readable, non-blank, non-symlink file inside `realSkillsRoot`. */
export function hasRealSkillOnDisk(skillsRoot: string, realSkillsRoot: string, name: string): boolean {
	const full = join(skillsRoot, name);
	const st = lstatSync(full, { throwIfNoEntry: false });
	if (!st?.isDirectory() || st.isSymbolicLink()) return false;
	const mdPath = join(full, "SKILL.md");
	const mdSt = lstatSync(mdPath, { throwIfNoEntry: false });
	if (!mdSt?.isFile() || mdSt.isSymbolicLink() || mdSt.size <= 0 || mdSt.size > MAX_SKILL_MD_BYTES) {
		return false;
	}
	try {
		if (
			!isStrictlyInsideDir(realpathNative(full), realSkillsRoot) ||
			!isStrictlyInsideDir(realpathNative(mdPath), realSkillsRoot)
		) {
			return false;
		}
		const buf = readFileSync(mdPath);
		return buf.byteLength <= MAX_SKILL_MD_BYTES && buf.toString("utf8").trim().length > 0;
	} catch {
		return false;
	}
}

/** Checks whether a pack root metadata file (`.drone-pack.json`) is a valid non-symlink JSON object. */
export function isValidPackJsonFileSync(filePath: string): boolean {
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st?.isFile() || st.isSymbolicLink() || st.size === 0 || st.size > MAX_PACK_META_BYTES) return false;
	try {
		const raw = safeJsonParse<unknown>(readFileSync(filePath, "utf8"));
		return Boolean(raw && typeof raw === "object" && !Array.isArray(raw));
	} catch {
		return false;
	}
}

/** Walks `dir` without following symlinks and returns a POSIX-relative-path -> sha256 map, or null if unsafe. */
export function collectRegularSkillFilesSync(dir: string): Map<string, string> | null {
	const resolvedDir = resolve(dir);
	const rootSt = lstatSync(resolvedDir, { throwIfNoEntry: false });
	if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return null;
	let realDir: string;
	try {
		realDir = realpathNative(resolvedDir);
	} catch {
		return null;
	}
	const out = new Map<string, string>();
	const walk = (curDir: string, prefix: string, depth: number): boolean => {
		if (depth > MAX_LEAF_DEPTH) return false;
		let names: string[];
		try {
			names = readdirSync(curDir).sort();
		} catch {
			return false;
		}
		for (const name of names) {
			const full = join(curDir, name);
			const rel = prefix ? `${prefix}/${name}` : name;
			const st = lstatSync(full, { throwIfNoEntry: false });
			if (!st || st.isSymbolicLink()) return false;
			if (st.isDirectory()) {
				if (!walk(full, rel, depth + 1)) return false;
				continue;
			}
			if (!st.isFile() || out.size >= MAX_LEAF_FILES) return false;
			try {
				if (!isStrictlyInsideDir(realpathNative(full), realDir)) return false;
			} catch {
				return false;
			}
			const digest = sha256RegularFileSync(full);
			if (!digest) return false;
			out.set(rel.replaceAll("\\", "/"), digest);
		}
		return true;
	};
	return walk(resolvedDir, "", 0) ? out : null;
}

function addSnapshot(map: Map<string, SkillFileHashMap[]>, key: string, snap: SkillFileHashMap): void {
	if (snap.size === 0) return;
	const k = key.toLowerCase();
	const list = map.get(k);
	if (list) list.push(snap);
	else map.set(k, [snap]);
}

/** Collects known Drone-bundled and installed managed plugin per-file SHA-256 maps keyed by lowercase skill slug. */
export function collectKnownManagedSkillHashes(
	agentDir: string,
	plugins: readonly InstalledPluginRecord[],
): ReadonlyMap<string, readonly SkillFileHashMap[]> {
	const out = new Map<string, SkillFileHashMap[]>();
	try {
		const bundled = loadBundledScienceSkills();
		for (const [skillId, files] of bundled) {
			const snap = new Map<string, string>();
			for (const f of files) snap.set(f.relativePath.replaceAll("\\", "/"), sha256Buffer(f.content));
			addSnapshot(out, skillId, snap);
		}
	} catch {
		// Bundled archive may be unavailable in minimal unit sandboxes.
	}
	const pluginsRoot = join(agentDir, "drone", "plugins");
	for (const plugin of plugins) {
		for (const skill of plugin.manifest.skills) {
			const skillDir = join(
				pluginsRoot,
				plugin.installId,
				"revisions",
				plugin.activeRevision,
				"skills",
				skill.id,
			);
			const snap = collectRegularSkillFilesSync(skillDir);
			if (snap) addSnapshot(out, skill.id, snap);
		}
	}
	return out;
}

interface LockFileEntry {
	readonly path?: unknown;
	readonly sha256?: unknown;
}

function isSafeLockRelPath(raw: string): boolean {
	if (!raw || raw.startsWith("/") || raw.includes("\\") || !SAFE_REL_FILE_RE.test(raw)) return false;
	return !raw
		.split("/")
		.some((seg) => !seg || seg === "." || seg === ".." || isPrototypeKey(seg.toLowerCase()));
}

/**
 * Verifies `.drone-source.json` in `dir`.
 * When `files` is present (or when `requireFiles` is true), every recorded file must exist as a non-symlink
 * regular file strictly inside `dir` and match its SHA-256 digest (and include `SKILL.md`).
 */
export function verifySourceLockIntegrity(dir: string, opts: { readonly requireFiles: boolean }): boolean {
	const lockPath = join(dir, DRONE_SOURCE_LOCK_FILENAME);
	const st = lstatSync(lockPath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_LOCK_BYTES) return false;
	let parsed: Record<string, unknown>;
	try {
		const raw = safeJsonParse<unknown>(readFileSync(lockPath, "utf8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
		parsed = raw as Record<string, unknown>;
	} catch {
		return false;
	}
	const validVersion = parsed.version === 1 || parsed.schemaVersion === 1;
	const hasSource =
		(typeof parsed.sourceUrl === "string" && parsed.sourceUrl.trim().length > 0) ||
		(typeof parsed.sourceRepo === "string" && parsed.sourceRepo.trim().length > 0);
	if (!validVersion || !hasSource) return false;

	const files = parsed.files;
	if (files === undefined) return !opts.requireFiles;
	if (!Array.isArray(files) || files.length === 0) return false;

	const diskFiles = collectRegularSkillFilesSync(dir);
	if (!diskFiles) return false;
	diskFiles.delete(DRONE_SOURCE_LOCK_FILENAME);

	const seen = new Set<string>();
	for (const entry of files as readonly LockFileEntry[]) {
		if (!entry || typeof entry !== "object") return false;
		if (typeof entry.path !== "string" || typeof entry.sha256 !== "string") return false;
		if (!isSafeLockRelPath(entry.path) || !HEX_SHA256_RE.test(entry.sha256)) return false;
		if (seen.has(entry.path)) return false;
		const actual = diskFiles.get(entry.path);
		if (!actual || actual.toLowerCase() !== entry.sha256.toLowerCase()) return false;
		seen.add(entry.path);
	}
	return seen.has("SKILL.md") && seen.size === diskFiles.size;
}

function matchesKnownSnapshot(
	diskFiles: ReadonlyMap<string, string>,
	snapshots: readonly SkillFileHashMap[] | undefined,
): boolean {
	if (!snapshots?.length) return false;
	return snapshots.some((snap) => {
		if (snap.size !== diskFiles.size) return false;
		for (const [rel, digest] of diskFiles) {
			if (snap.get(rel) !== digest) return false;
		}
		return true;
	});
}

/**
 * Strict provenance & edit-protection check for any leaf skill under `research-packs/*`:
 * never trusts directory/legacy names alone; rejects symlinks/extra unmanaged files; requires intact
 * `.drone-source.json` 1:1 file hashes OR every file matching a known Drone-managed/bundled snapshot.
 */
export function isVerifiedManagedPackLeaf(
	skillDir: string,
	leaf: string,
	relativePath: string,
	candidateRepl: string | undefined,
	owners: ComponentOwnersTable,
	knownHashes: ReadonlyMap<string, readonly SkillFileHashMap[]>,
): boolean {
	const leafOwner = Object.hasOwn(owners, `skill:${leaf}`) ? owners[`skill:${leaf}`] : undefined;
	const relOwner = Object.hasOwn(owners, `skill:${relativePath}`)
		? owners[`skill:${relativePath}`]
		: undefined;
	if (leafOwner?.managedByDrone === false || relOwner?.managedByDrone === false) return false;
	if (verifySourceLockIntegrity(skillDir, { requireFiles: true })) return true;
	const diskFiles = collectRegularSkillFilesSync(skillDir);
	if (!diskFiles?.has("SKILL.md")) return false;
	if (matchesKnownSnapshot(diskFiles, knownHashes.get(leaf.toLowerCase()))) return true;
	if (candidateRepl && matchesKnownSnapshot(diskFiles, knownHashes.get(candidateRepl.toLowerCase()))) {
		return true;
	}
	return false;
}
