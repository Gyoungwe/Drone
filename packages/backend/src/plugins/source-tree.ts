import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { mkdir, open, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { PluginsReadSkillDocResult } from "@gyoungwe/drone-contracts/nsh-protocol";
import { isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { hasControlChars, sha256Hex } from "../nsh-host/handlers/skills-security";
import { NshHostError } from "../nsh-host/types";
import type { PluginRegistryStore } from "./registry";

export interface SourceTreeLimits {
	readonly maxFiles?: number;
	readonly maxFileBytes?: number;
	readonly maxTotalBytes?: number;
	readonly maxDepth?: number;
}

export interface SafeSourceFile {
	readonly relativePath: string;
	readonly content: Buffer;
	readonly sizeBytes: number;
	readonly sha256: string;
}

export const DEFAULT_SOURCE_TREE_LIMITS: Required<SourceTreeLimits> = {
	maxFiles: 256,
	maxFileBytes: 1024 * 1024,
	maxTotalBytes: 8 * 1024 * 1024,
	maxDepth: 10,
};

const PROTO_SEGMENT_RE = /^(?:__proto__|constructor|prototype)$/iu;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/u;
const ENCODED_UNSAFE_RE = /(?:%2f|%5c|%00|%25(?:2f|5c|00|2e))/iu;
const IGNORED_SOURCE_NAMES = new Set(["__pycache__", ".ds_store", ".git", ".venv", "venv", "node_modules"]);
const IGNORED_SOURCE_EXT_RE = /\.(?:pyc|pyo)$/iu;
const LICENSE_TEXT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
	[/\bapache\s+license\b[\s\S]{0,120}\bversion\s+2\.0\b|\bapache-2\.0\b/iu, "Apache-2.0"],
	[/\bmit\s+license\b|permission is hereby granted,\s*free of charge/iu, "MIT"],
	[/\bgnu\s+general\s+public\s+license\b[\s\S]{0,80}\bversion\s+3\b/iu, "GPL-3.0"],
	[/\bgnu\s+general\s+public\s+license\b[\s\S]{0,80}\bversion\s+2\b/iu, "GPL-2.0"],
	[/\bmozilla\s+public\s+license\b[\s\S]{0,80}\bversion\s+2\.0\b|\bmpl-2\.0\b/iu, "MPL-2.0"],
	[/\bisc\s+license\b/iu, "ISC"],
	[/\bbsd\s+3-clause\b|neither the name of/iu, "BSD-3-Clause"],
	[/\bbsd\s+2-clause\b/iu, "BSD-2-Clause"],
];
const LICENSE_CANDIDATE_FILES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING", "SKILL_LICENSES.md"];

export const isIgnoredSourceEntry = (name: string): boolean =>
	IGNORED_SOURCE_NAMES.has(name.toLowerCase()) || IGNORED_SOURCE_EXT_RE.test(name);

export const isIgnoredSourcePath = (relPath: string): boolean =>
	relPath.split("/").some((seg) => isIgnoredSourceEntry(seg));

export function detectSpdxLicenseFromText(rawText: string): string | null {
	const sample = rawText.slice(0, 4096);
	for (const [pattern, spdx] of LICENSE_TEXT_RULES) if (pattern.test(sample)) return spdx;
	return null;
}

export function detectLicenseFromTree(
	files: ReadonlyMap<string, { readonly content: Buffer }>,
): string | null {
	const byLower = new Map<string, { readonly content: Buffer }>();
	for (const [k, v] of files) byLower.set(k.toLowerCase(), v);
	for (const candidate of LICENSE_CANDIDATE_FILES) {
		const entry = files.get(candidate) ?? byLower.get(candidate.toLowerCase());
		const detected = entry
			? detectSpdxLicenseFromText(entry.content.subarray(0, 4096).toString("utf8"))
			: null;
		if (detected) return detected;
	}
	return null;
}

function decodeSegmentSafely(seg: string): string {
	let cur = seg;
	for (let i = 0; i < 2; i += 1) {
		try {
			const next = decodeURIComponent(cur);
			if (next === cur) break;
			cur = next;
		} catch {
			throw new NshHostError("INVALID_PATH", `Malformed percent-encoding in plugin path segment: ${seg}`);
		}
	}
	return cur;
}

export function assertSafeTreeRelativePath(
	rawPath: string,
	maxDepth = DEFAULT_SOURCE_TREE_LIMITS.maxDepth,
): string {
	if (typeof rawPath !== "string" || !rawPath.trim()) {
		throw new NshHostError("INVALID_PATH", "Empty relative path in plugin source");
	}
	if (
		rawPath.includes("\0") ||
		hasControlChars(rawPath) ||
		rawPath.includes("\\") ||
		ENCODED_UNSAFE_RE.test(rawPath)
	) {
		throw new NshHostError("INVALID_PATH", `Unsafe characters in plugin path: ${rawPath}`);
	}
	if (isAbsolute(rawPath) || rawPath.startsWith("/") || DRIVE_PREFIX_RE.test(rawPath)) {
		throw new NshHostError("INVALID_PATH", `Absolute path refused in plugin source: ${rawPath}`);
	}
	const segments = rawPath.split("/");
	if (segments.length > maxDepth) {
		throw new NshHostError("INVALID_PATH", `Path depth exceeds limit (${maxDepth}): ${rawPath}`);
	}
	for (const seg of segments) {
		const decoded = seg.includes("%") ? decodeSegmentSafely(seg) : seg;
		if (
			!seg ||
			seg === "." ||
			seg === ".." ||
			decoded === "." ||
			decoded === ".." ||
			decoded.includes("/") ||
			decoded.includes("\\") ||
			decoded.includes("\0") ||
			hasControlChars(decoded)
		) {
			throw new NshHostError("INVALID_PATH", `Path traversal segment refused: ${rawPath}`);
		}
		if (
			isPrototypeKey(seg) ||
			PROTO_SEGMENT_RE.test(seg) ||
			isPrototypeKey(decoded) ||
			PROTO_SEGMENT_RE.test(decoded)
		) {
			throw new NshHostError("INVALID_PATH", `Prototype key segment refused: ${rawPath}`);
		}
	}
	return segments.join("/");
}

export function validateSourceTreeEntries(
	entries: ReadonlyArray<{ readonly relativePath: string; readonly content: Buffer }>,
	limits?: SourceTreeLimits,
): readonly SafeSourceFile[] {
	const cfg = { ...DEFAULT_SOURCE_TREE_LIMITS, ...limits };
	const seenLower = new Map<string, string>();
	const out: SafeSourceFile[] = [];
	let totalBytes = 0;

	for (const entry of entries) {
		const rel = assertSafeTreeRelativePath(entry.relativePath, cfg.maxDepth);
		if (isIgnoredSourcePath(rel)) continue;
		if (out.length >= cfg.maxFiles) {
			throw new NshHostError("BUNDLE_TOO_LARGE", `Plugin file count exceeds limit (${cfg.maxFiles})`);
		}
		const lower = rel.toLowerCase();
		const prev = seenLower.get(lower);
		if (prev)
			throw new NshHostError(
				"CASE_COLLISION",
				`Case-insensitive path collision between "${prev}" and "${rel}"`,
			);
		seenLower.set(lower, rel);
		const sizeBytes = entry.content.byteLength;
		if (sizeBytes > cfg.maxFileBytes) {
			throw new NshHostError(
				"BUNDLE_TOO_LARGE",
				`File "${rel}" exceeds max size (${cfg.maxFileBytes} bytes)`,
			);
		}
		totalBytes += sizeBytes;
		if (totalBytes > cfg.maxTotalBytes) {
			throw new NshHostError(
				"BUNDLE_TOO_LARGE",
				`Plugin total size exceeds limit (${cfg.maxTotalBytes} bytes)`,
			);
		}
		out.push({ relativePath: rel, content: entry.content, sizeBytes, sha256: sha256Hex(entry.content) });
	}
	return out.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

async function readRegularFileBounded(filePath: string, maxBytes: number): Promise<Buffer> {
	const handle = await open(
		filePath,
		constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
	);
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new NshHostError("INVALID_PATH", `Refused non-regular file: ${filePath}`);
		if (stat.nlink > 1) throw new NshHostError("INVALID_PATH", `Refused hardlinked file: ${filePath}`);
		if (stat.size > maxBytes) {
			throw new NshHostError("BUNDLE_TOO_LARGE", `File exceeds max allowed bytes (${maxBytes})`);
		}
		const chunks: Buffer[] = [];
		let totalRead = 0;
		const buf = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, maxBytes + 1)));
		for (;;) {
			const { bytesRead } = await handle.read(buf, 0, buf.length, null);
			if (bytesRead === 0) break;
			totalRead += bytesRead;
			if (totalRead > maxBytes) {
				throw new NshHostError("BUNDLE_TOO_LARGE", "File grew beyond allowed limit while reading");
			}
			chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
		}
		return Buffer.concat(chunks, totalRead);
	} finally {
		await handle.close();
	}
}

export async function readSafeSourceTree(
	rootDir: string,
	limits?: SourceTreeLimits,
): Promise<readonly SafeSourceFile[]> {
	const cfg = { ...DEFAULT_SOURCE_TREE_LIMITS, ...limits };
	const rootStat = lstatSync(rootDir, { throwIfNoEntry: false });
	if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new NshHostError("INVALID_PATH", "Plugin source root must be a regular directory");
	}

	const rawEntries: Array<{ relativePath: string; content: Buffer }> = [];
	const seenDirsLower = new Set<string>();
	let remainingBytes = cfg.maxTotalBytes;

	async function walk(prefix: string, depth: number): Promise<void> {
		if (depth > cfg.maxDepth) {
			throw new NshHostError("INVALID_PATH", `Directory nesting exceeds max depth (${cfg.maxDepth})`);
		}
		const dirPath = join(rootDir, prefix);
		if (prefix) {
			const dirStat = lstatSync(dirPath, { throwIfNoEntry: false });
			if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
				throw new NshHostError("INVALID_PATH", `Refused symlink or non-directory: ${prefix}`);
			}
		}
		const entries = await readdir(dirPath, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
				throw new NshHostError("INVALID_PATH", `Refused symlink or special file: ${prefix}${entry.name}`);
			}
			if (isIgnoredSourceEntry(entry.name)) continue;
			const rel = assertSafeTreeRelativePath(`${prefix}${entry.name}`, cfg.maxDepth);
			if (entry.isDirectory()) {
				const lowerDir = rel.toLowerCase();
				if (seenDirsLower.has(lowerDir)) {
					throw new NshHostError("CASE_COLLISION", `Case-insensitive directory collision: ${rel}`);
				}
				seenDirsLower.add(lowerDir);
				await walk(`${rel}/`, depth + 1);
				continue;
			}
			if (rawEntries.length >= cfg.maxFiles) {
				throw new NshHostError("BUNDLE_TOO_LARGE", `Plugin file count exceeds limit (${cfg.maxFiles})`);
			}
			const maxAllowed = Math.min(remainingBytes, cfg.maxFileBytes);
			const content = await readRegularFileBounded(join(rootDir, rel), maxAllowed);
			remainingBytes -= content.byteLength;
			rawEntries.push({ relativePath: rel, content });
		}
	}

	await walk("", 1);
	return validateSourceTreeEntries(rawEntries, cfg);
}

/** Copies static snapshot files with 0600 mode only; never executes any scripts or install hooks. */
export async function copyStaticSnapshot(files: readonly SafeSourceFile[], destDir: string): Promise<void> {
	await mkdir(destDir, { recursive: true, mode: 0o700 });
	for (const file of files) {
		const rel = assertSafeTreeRelativePath(file.relativePath);
		if (isIgnoredSourcePath(rel)) continue;
		const target = join(destDir, rel);
		await mkdir(dirname(target), { recursive: true, mode: 0o700 });
		await writeFile(target, file.content, { mode: 0o600 });
	}
}

export function computeTreeDigest(files: readonly SafeSourceFile[]): string {
	const hash = createHash("sha256");
	const sorted = [...files].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
	for (const f of sorted) {
		hash.update(f.relativePath);
		hash.update("\0");
		hash.update(f.sha256);
		hash.update("\n");
	}
	return hash.digest("hex");
}

const DEFAULT_SKILL_DOC_MAX_BYTES = 32 * 1024;
const SAFE_SKILL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const SAFE_SINGLE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;

function isStrictlyInside(candidate: string, root: string): boolean {
	const rel = relative(root, candidate);
	return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function readBoundedRegularFileSync(
	realDoc: string,
	maxBytes: number,
	skillId: string,
): { readonly content: string; readonly truncated: boolean; readonly totalBytes: number } {
	const fd = openSync(realDoc, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile() || fdStat.nlink > 1) {
			throw new NshHostError("INVALID_PATH", `Refused non-regular SKILL.md for ${skillId}`);
		}
		const toRead = Math.min(fdStat.size, maxBytes);
		const buf = Buffer.alloc(toRead);
		let offset = 0;
		while (offset < toRead) {
			const n = readSync(fd, buf, offset, toRead - offset, offset);
			if (n === 0) break;
			offset += n;
		}
		return {
			content: buf.subarray(0, offset).toString("utf8"),
			truncated: fdStat.size > maxBytes,
			totalBytes: fdStat.size,
		};
	} finally {
		closeSync(fd);
	}
}

export function readPluginSkillDoc(
	store: PluginRegistryStore,
	pluginKey: string,
	rawSkillId: string,
	maxBytesInput?: number,
): PluginsReadSkillDocResult {
	const skillId = String(rawSkillId ?? "").trim();
	if (!SAFE_SKILL_ID_RE.test(skillId) || skillId.includes("..")) {
		throw new NshHostError("INVALID_PATH", `Invalid skillId: ${skillId}`);
	}
	const rec = store.read().plugins.find((p) => p.pluginKey === pluginKey);
	if (!rec) throw new NshHostError("NOT_FOUND", `Installed plugin not found: ${pluginKey}`);
	const skillEntry = rec.manifest.skills.find((s) => s.id === skillId);
	if (!skillEntry) throw new NshHostError("NOT_FOUND", `Skill "${skillId}" not found in ${pluginKey}`);
	if (
		!SAFE_SINGLE_SEGMENT_RE.test(rec.installId) ||
		!SAFE_SINGLE_SEGMENT_RE.test(rec.activeRevision) ||
		rec.installId.includes("..") ||
		rec.activeRevision.includes("..")
	) {
		throw new NshHostError("INVALID_PATH", "Invalid plugin installId or revision");
	}
	const safeRel = assertSafeTreeRelativePath(skillEntry.relativePath);
	if (!safeRel.startsWith("skills/")) {
		throw new NshHostError("INVALID_PATH", `Skill path must reside under skills/: ${safeRel}`);
	}
	const revDir = resolve(store.rootDir, rec.installId, "revisions", rec.activeRevision);
	const docPath = resolve(revDir, safeRel, "SKILL.md");
	const st = isStrictlyInside(docPath, revDir) ? lstatSync(docPath, { throwIfNoEntry: false }) : null;
	if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
		throw new NshHostError("NOT_FOUND", `SKILL.md not available for ${skillId}`);
	}
	let realRoot: string;
	let realRevDir: string;
	let realDoc: string;
	try {
		realRoot = realpathSync(store.rootDir);
		realRevDir = realpathSync(revDir);
		realDoc = realpathSync(docPath);
	} catch {
		throw new NshHostError("NOT_FOUND", `SKILL.md not available for ${skillId}`);
	}
	if (!isStrictlyInside(realRevDir, realRoot) || !isStrictlyInside(realDoc, realRevDir)) {
		throw new NshHostError("INVALID_PATH", "SKILL.md symlink target escapes plugin revision directory");
	}
	const maxBytes = Math.min(Math.max(256, maxBytesInput ?? DEFAULT_SKILL_DOC_MAX_BYTES), 128 * 1024);
	return { pluginKey: rec.pluginKey, skillId, ...readBoundedRegularFileSync(realDoc, maxBytes, skillId) };
}
