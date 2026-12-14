import { createHash } from "node:crypto";
import { extname } from "node:path";
import type { DroneSourceLockV1 } from "../nsh-protocol/types-skills.ts";

export const MAX_BUNDLE_FILES = 64;
export const MAX_BUNDLE_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_BUNDLE_TOTAL_BYTES = 8 * 1024 * 1024;
export const MAX_BUNDLE_DEPTH = 6;
export const DRONE_SOURCE_LOCK_FILENAME = ".drone-source.json";

export interface ScannableBundleFile {
	readonly relativePath: string;
	readonly content: Buffer;
	readonly sizeBytes: number;
	readonly sha256: string;
	readonly isText: boolean;
}

export class SkillBundlePathError extends Error {
	readonly code = "INVALID_PATH";
	constructor(message: string) {
		super(message);
		this.name = "SkillBundlePathError";
	}
}

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._+-]+$/u;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/u;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const ALLOWED_TOP_DIRS = new Set(["references", "assets", "scripts"]);
const EXECUTABLE_EXTENSIONS = new Set(
	".sh,.bash,.zsh,.fish,.ksh,.py,.js,.mjs,.cjs,.ts,.mts,.cts,.rb,.pl,.ps1,.bat,.cmd,.r".split(","),
);

export const sha256Hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

export function hasControlChars(value: string): boolean {
	for (const ch of value) {
		const cp = ch.codePointAt(0) ?? 0;
		if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
	}
	return false;
}

export function isValidSkillSlug(value: string): boolean {
	return SAFE_SLUG_RE.test(value) && !value.includes("..") && !WINDOWS_RESERVED_NAME_RE.test(value);
}

export function isTextBuffer(buf: Buffer): boolean {
	return !buf.subarray(0, 8192).includes(0);
}

export function assertSafeBundleRelativePath(relativePath: string): string {
	if (
		hasControlChars(relativePath) ||
		relativePath !== relativePath.trim() ||
		!relativePath ||
		relativePath.length > 256
	) {
		throw new SkillBundlePathError(`Unsafe bundle path rejected: ${JSON.stringify(relativePath)}`);
	}
	if (
		relativePath.startsWith("/") ||
		relativePath.startsWith("\\") ||
		relativePath.includes("\\") ||
		WINDOWS_DRIVE_RE.test(relativePath)
	) {
		throw new SkillBundlePathError(`Unsafe bundle path rejected: ${relativePath}`);
	}
	const segments = relativePath.split("/");
	if (segments.length > MAX_BUNDLE_DEPTH) {
		throw new SkillBundlePathError(`Bundle path exceeds max depth (${MAX_BUNDLE_DEPTH})`);
	}
	for (const seg of segments) {
		if (
			!seg ||
			seg === "." ||
			seg === ".." ||
			seg.includes("..") ||
			seg.endsWith(".") ||
			WINDOWS_RESERVED_NAME_RE.test(seg) ||
			!SAFE_FILENAME_RE.test(seg)
		) {
			throw new SkillBundlePathError(`Unsafe bundle path segment rejected: ${relativePath}`);
		}
	}
	return relativePath;
}

export function assertUniqueBundlePaths(relativePaths: readonly string[]): void {
	const seenLower = new Map<string, string>();
	const dirs = new Set<string>();
	for (const rawPath of relativePaths) {
		const clean = assertSafeBundleRelativePath(rawPath);
		const lower = clean.normalize("NFC").toLowerCase();
		const prev = seenLower.get(lower);
		if (prev !== undefined) {
			throw new SkillBundlePathError(`Colliding bundle path: "${clean}" conflicts with "${prev}".`);
		}
		seenLower.set(lower, clean);
		const parts = lower.split("/");
		for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join("/"));
	}
	for (const [lower, original] of seenLower) {
		if (dirs.has(lower)) throw new SkillBundlePathError(`Colliding file/dir path: ${original}`);
	}
}

export function isAllowedSkillBundlePath(relativePath: string): boolean {
	try {
		const segments = assertSafeBundleRelativePath(relativePath).split("/");
		if (segments.length === 1) {
			const upper = (segments[0] ?? "").toUpperCase();
			return (
				upper === "SKILL.MD" || upper === "README.MD" || upper === "LICENSE" || upper.startsWith("LICENSE.")
			);
		}
		return ALLOWED_TOP_DIRS.has(segments[0] ?? "");
	} catch {
		return false;
	}
}

export function isExecutableScriptPath(relativePath: string): boolean {
	const norm = relativePath.replaceAll("\\", "/");
	return norm.toLowerCase().startsWith("scripts/") || EXECUTABLE_EXTENSIONS.has(extname(norm).toLowerCase());
}

export function hasShebangHeader(buf: Buffer): boolean {
	if (buf.byteLength >= 6 && buf[0] === 0xff && buf[1] === 0xfe) {
		return buf[2] === 0x23 && buf[3] === 0x00 && buf[4] === 0x21 && buf[5] === 0x00;
	}
	if (buf.byteLength >= 6 && buf[0] === 0xfe && buf[1] === 0xff) {
		return buf[2] === 0x00 && buf[3] === 0x23 && buf[4] === 0x00 && buf[5] === 0x21;
	}
	const off = buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
	return buf.byteLength >= off + 2 && buf[off] === 0x23 && buf[off + 1] === 0x21;
}

export function buildDroneSourceLock(params: {
	sourceId?: string;
	sourceRepo?: string;
	sourceUrl: string;
	ref?: string;
	subdirPath?: string;
	commitSha?: string;
	slug: string;
	installedAt?: string;
	importedAt?: string;
	scannedAt: string;
	hasScripts: boolean;
	license?: string;
	files: ReadonlyArray<{ relativePath: string; sha256: string; sizeBytes: number }>;
}): DroneSourceLockV1 {
	const timestamp = params.installedAt ?? params.importedAt ?? new Date().toISOString();
	return {
		version: 1,
		schemaVersion: 1,
		...(params.sourceId ? { sourceId: params.sourceId } : {}),
		...(params.sourceRepo ? { sourceRepo: params.sourceRepo } : {}),
		sourceUrl: params.sourceUrl,
		...(params.ref ? { ref: params.ref } : {}),
		...(params.subdirPath ? { subdirPath: params.subdirPath } : {}),
		...(params.commitSha ? { commitSha: params.commitSha } : {}),
		slug: params.slug,
		installedAt: timestamp,
		importedAt: params.importedAt ?? timestamp,
		scannedAt: params.scannedAt,
		hasScripts: params.hasScripts,
		requiresScriptApproval: true,
		...(params.license ? { license: params.license } : {}),
		files: [...params.files]
			.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
			.map((f) => ({ path: f.relativePath, sha256: f.sha256, sizeBytes: f.sizeBytes })),
	};
}
