import { createHash } from "node:crypto";
import { extname } from "node:path";
import { NshHostError } from "../types";

export const MAX_PPT_MASTER_PATH_LENGTH = 512;
export const MAX_PPT_MASTER_PATH_DEPTH = 12;
export const MAX_PPT_MASTER_SEGMENT_LENGTH = 128;

const MAX_SCAN_ALIAS_LENGTH = 256;
const MAX_SCAN_ALIAS_DEPTH = 6;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._+-]+$/u;
const SAFE_EXT_RE = /^\.[A-Za-z0-9+_-]{1,16}$/u;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/u;
const WINDOWS_ILLEGAL_CHARS_RE = /[<>:"|?*]/u;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu;
const EDGE_WHITESPACE_RE = /^\s|\s$/u;

function hasForbiddenControlOrBidi(value: string): boolean {
	for (const ch of value) {
		const cp = ch.codePointAt(0) ?? 0;
		if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
		if (
			(cp >= 0x200b && cp <= 0x200f) ||
			(cp >= 0x202a && cp <= 0x202e) ||
			(cp >= 0x2066 && cp <= 0x2069) ||
			cp === 0x061c ||
			cp === 0xfeff ||
			(cp >= 0xe0000 && cp <= 0xe007f)
		) {
			return true;
		}
	}
	return false;
}

function failInvalidArchive(message: string): never {
	throw new NshHostError("INVALID_ARCHIVE", message);
}

export function assertSafePptMasterRelativePath(rawPath: string): string {
	const normalized = rawPath.normalize("NFC");
	if (!normalized || normalized.length > MAX_PPT_MASTER_PATH_LENGTH) {
		failInvalidArchive(`Unsafe ppt-master archive path length: ${JSON.stringify(rawPath)}`);
	}
	if (
		normalized.startsWith("/") ||
		normalized.endsWith("/") ||
		normalized.includes("\\") ||
		WINDOWS_DRIVE_RE.test(normalized)
	) {
		failInvalidArchive(`Unsafe ppt-master archive path syntax: ${normalized}`);
	}
	if (hasForbiddenControlOrBidi(normalized)) {
		failInvalidArchive(`Unsafe control or bidi character in archive path: ${JSON.stringify(rawPath)}`);
	}
	const segments = normalized.split("/");
	if (segments.length < 1 || segments.length > MAX_PPT_MASTER_PATH_DEPTH) {
		failInvalidArchive(`Archive path depth out of bounds (1..${MAX_PPT_MASTER_PATH_DEPTH}): ${normalized}`);
	}
	for (const seg of segments) {
		if (!seg || seg.length > MAX_PPT_MASTER_SEGMENT_LENGTH) {
			failInvalidArchive(`Invalid archive path segment length: ${normalized}`);
		}
		if (seg === "." || seg === "..") {
			failInvalidArchive(`Refused traversal segment in archive path: ${normalized}`);
		}
		if (EDGE_WHITESPACE_RE.test(seg) || seg.endsWith(".")) {
			failInvalidArchive(`Refused edge whitespace or trailing dot in archive path: ${normalized}`);
		}
		if (WINDOWS_ILLEGAL_CHARS_RE.test(seg) || WINDOWS_RESERVED_NAME_RE.test(seg)) {
			failInvalidArchive(`Refused Windows-unsafe archive path segment: ${normalized}`);
		}
	}
	return normalized;
}

export function assertUniquePptMasterArchivePaths(relativePaths: readonly string[]): void {
	const seenFiles = new Map<string, string>();
	const seenDirs = new Set<string>();
	for (const rawPath of relativePaths) {
		const normalized = assertSafePptMasterRelativePath(rawPath);
		const lower = normalized.toLowerCase();
		const prev = seenFiles.get(lower);
		if (prev !== undefined) {
			failInvalidArchive(`Colliding ppt-master archive path: "${normalized}" conflicts with "${prev}"`);
		}
		seenFiles.set(lower, normalized);
		const parts = lower.split("/");
		for (let i = 1; i < parts.length; i += 1) {
			seenDirs.add(parts.slice(0, i).join("/"));
		}
	}
	for (const [lower, original] of seenFiles) {
		if (seenDirs.has(lower)) {
			failInvalidArchive(`Colliding file and directory archive path: ${original}`);
		}
	}
}

function shortHash(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

function isSafeAsciiScanSegment(seg: string): boolean {
	return (
		SAFE_FILENAME_RE.test(seg) &&
		!seg.includes("..") &&
		!seg.endsWith(".") &&
		seg !== "." &&
		seg !== ".." &&
		!WINDOWS_RESERVED_NAME_RE.test(seg)
	);
}

function aliasSegment(seg: string, index: number, segIdx: number, keepExt: boolean): string {
	const rawExt = keepExt ? extname(seg) : "";
	const ext = rawExt && SAFE_EXT_RE.test(rawExt) ? rawExt : "";
	return `seg_${index}_${segIdx}_${shortHash(seg)}${ext}`;
}

export function toSecurityScanAliasPath(relativePath: string, index: number): string {
	const normalized = relativePath.normalize("NFC");
	const segments = normalized.split("/");
	if (
		normalized.length <= MAX_SCAN_ALIAS_LENGTH &&
		segments.length <= MAX_SCAN_ALIAS_DEPTH &&
		segments.every(isSafeAsciiScanSegment)
	) {
		return normalized;
	}
	const mapped = segments.map((seg, segIdx) => {
		const isLast = segIdx === segments.length - 1;
		return isSafeAsciiScanSegment(seg) && seg.length <= 48 ? seg : aliasSegment(seg, index, segIdx, isLast);
	});
	const candidate = mapped.join("/");
	if (mapped.length <= MAX_SCAN_ALIAS_DEPTH && candidate.length <= MAX_SCAN_ALIAS_LENGTH) {
		return candidate;
	}
	const first = mapped[0] ?? `seg_${index}_0`;
	const last = mapped.at(-1) ?? `seg_${index}_last`;
	const safeFirst = first.length <= 32 ? first : aliasSegment(first, index, 0, false);
	const safeLast = last.length <= 64 ? last : aliasSegment(last, index, segments.length - 1, true);
	if (segments.length === 1) return safeLast;
	return `${safeFirst}/d_${index}_${shortHash(normalized)}/${safeLast}`;
}
