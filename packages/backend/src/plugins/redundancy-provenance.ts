import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";
import { DRONE_SOURCE_LOCK_FILENAME } from "../nsh-host/handlers/skills-security";
import type { ComponentOwnersTable } from "./component-owners";
import type { InstalledPluginRecord } from "./registry";
import { loadBundledScienceSkills } from "./science-bundled-source";
import { isStrictlyInsideDir } from "./science-local-source";

const MAX_LOCK_BYTES = 256 * 1024;
const MAX_SKILL_MD_BYTES = 1024 * 1024;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/iu;
const SAFE_REL_FILE_RE = /^[A-Za-z0-9._/-]+$/u;
const realpathNative = (p: string): string => (realpathSync.native ?? realpathSync)(p);

const sha256Buffer = (buf: Buffer | Uint8Array): string => createHash("sha256").update(buf).digest("hex");

export function sha256RegularFileSync(filePath: string, maxBytes = MAX_SKILL_MD_BYTES): string | null {
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
	try {
		return sha256Buffer(readFileSync(filePath));
	} catch {
		return null;
	}
}

function addHash(map: Map<string, Set<string>>, key: string, hash: string): void {
	const k = key.toLowerCase();
	let set = map.get(k);
	if (!set) {
		set = new Set<string>();
		map.set(k, set);
	}
	set.add(hash);
}

/** Collects known Drone-bundled and installed managed plugin `SKILL.md` SHA-256 digests keyed by lowercase skill slug. */
export function collectKnownManagedSkillHashes(
	agentDir: string,
	plugins: readonly InstalledPluginRecord[],
): ReadonlyMap<string, ReadonlySet<string>> {
	const out = new Map<string, Set<string>>();
	try {
		const bundled = loadBundledScienceSkills();
		for (const [skillId, files] of bundled) {
			const md = files.find((f) => f.relativePath === "SKILL.md");
			if (md) addHash(out, skillId, sha256Buffer(md.content));
		}
	} catch {
		// Bundled archive may be unavailable in minimal unit sandboxes.
	}
	const pluginsRoot = join(agentDir, "drone", "plugins");
	for (const plugin of plugins) {
		for (const skill of plugin.manifest.skills) {
			const mdPath = join(
				pluginsRoot,
				plugin.installId,
				"revisions",
				plugin.activeRevision,
				"skills",
				skill.id,
				"SKILL.md",
			);
			const digest = sha256RegularFileSync(mdPath);
			if (digest) addHash(out, skill.id, digest);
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

	const resolvedDir = resolve(dir);
	let realDir: string;
	try {
		realDir = realpathNative(resolvedDir);
	} catch {
		return false;
	}
	let sawSkillMd = false;
	for (const entry of files as readonly LockFileEntry[]) {
		if (!entry || typeof entry !== "object") return false;
		if (typeof entry.path !== "string" || typeof entry.sha256 !== "string") return false;
		if (!isSafeLockRelPath(entry.path) || !HEX_SHA256_RE.test(entry.sha256)) return false;
		const full = resolve(resolvedDir, entry.path);
		if (!isStrictlyInsideDir(full, resolvedDir)) return false;
		const fst = lstatSync(full, { throwIfNoEntry: false });
		if (!fst || fst.isSymbolicLink() || !fst.isFile()) return false;
		try {
			if (!isStrictlyInsideDir(realpathNative(full), realDir)) return false;
		} catch {
			return false;
		}
		const actual = sha256RegularFileSync(full);
		if (!actual || actual.toLowerCase() !== entry.sha256.toLowerCase()) return false;
		if (entry.path === "SKILL.md") sawSkillMd = true;
	}
	return sawSkillMd;
}

/**
 * Strict provenance & edit-protection check for any leaf skill under `research-packs/*`:
 * never trusts directory/legacy names alone; requires intact `.drone-source.json` file hashes OR
 * exact `SKILL.md` SHA-256 match against a known Drone-managed/bundled skill.
 */
export function isVerifiedManagedPackLeaf(
	skillDir: string,
	leaf: string,
	relativePath: string,
	candidateRepl: string | undefined,
	owners: ComponentOwnersTable,
	knownHashes: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
	const leafOwner = Object.hasOwn(owners, `skill:${leaf}`) ? owners[`skill:${leaf}`] : undefined;
	const relOwner = Object.hasOwn(owners, `skill:${relativePath}`)
		? owners[`skill:${relativePath}`]
		: undefined;
	if (leafOwner?.managedByDrone === false || relOwner?.managedByDrone === false) return false;
	if (verifySourceLockIntegrity(skillDir, { requireFiles: true })) return true;
	const mdHash = sha256RegularFileSync(join(skillDir, "SKILL.md"));
	if (!mdHash) return false;
	if (knownHashes.get(leaf.toLowerCase())?.has(mdHash)) return true;
	if (candidateRepl && knownHashes.get(candidateRepl.toLowerCase())?.has(mdHash)) return true;
	return false;
}
