import { gunzipSync } from "node:zlib";
import { isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { fetchSafeHttpsBuffer } from "../nsh-host/handlers/skills-fetch";
import { NshHostError } from "../nsh-host/types";
import { SCIENCE_SKILLS_BASELINE_COMMIT, SCIENCE_SKILLS_REPO } from "./science-packs";
import { assertSafeTreeRelativePath, type SafeSourceFile, validateSourceTreeEntries } from "./source-tree";

export type ScienceArchiveFetcher = (archiveUrl: string) => Promise<Buffer>;

const SAFE_SKILL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_TAR_BYTES = 64 * 1024 * 1024;
const MAX_TAR_ENTRIES = 4_096;
const MAX_SINGLE_TAR_FILE_BYTES = 1024 * 1024;
const MAX_ARCHIVE_EXTRACTED_FILES = 2_048;
const MAX_ARCHIVE_EXTRACTED_BYTES = 32 * 1024 * 1024;
const TAR_BLOCK_SIZE = 512;
const ARCHIVE_ALLOWED_HOSTS = ["codeload.github.com", "github.com"] as const;
const FORBIDDEN_TAR_TYPES = new Set(["1", "2", "3", "4", "6"]);
const ENCODED_TRAVERSAL_RE = /%2e%2e|%2e\.|\.%2e|%2f|%5c|%00/iu;
const SCIENCE_COMMIT_SHA_40_RE = /^[0-9a-f]{40}$/u;

export function assertValidScienceCommit(commitSha?: string): string {
	const raw = (commitSha ?? SCIENCE_SKILLS_BASELINE_COMMIT).trim();
	if (raw === SCIENCE_SKILLS_BASELINE_COMMIT || SCIENCE_COMMIT_SHA_40_RE.test(raw)) return raw;
	throw new NshHostError("INVALID_ARGS", `Invalid science-skills commit SHA: ${commitSha ?? ""}`);
}

export function defaultScienceArchiveUrl(commitSha = SCIENCE_SKILLS_BASELINE_COMMIT): string {
	const validCommit = assertValidScienceCommit(commitSha);
	return `https://codeload.github.com/${SCIENCE_SKILLS_REPO}/tar.gz/${validCommit}`;
}

function readTarString(buf: Buffer, offset: number, length: number): string {
	const end = buf.indexOf(0, offset);
	const sliceEnd = end >= offset && end < offset + length ? end : offset + length;
	return buf.subarray(offset, sliceEnd).toString("utf8");
}

function parseTarOctal(buf: Buffer, offset: number, length: number): number {
	const raw = readTarString(buf, offset, length).trim().replaceAll("\0", "");
	if (!raw) return 0;
	if (!/^[0-7]+$/u.test(raw)) {
		throw new NshHostError("INVALID_ARCHIVE", "Malformed tar octal field");
	}
	const parsed = Number.parseInt(raw, 8);
	if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_TAR_BYTES) {
		throw new NshHostError("INVALID_ARCHIVE", "Tar entry size out of bounds");
	}
	return parsed;
}

function parsePaxPath(data: Buffer): string | undefined {
	let idx = 0;
	while (idx < data.length) {
		const sp = data.indexOf(0x20, idx);
		if (sp <= idx) break;
		const len = Number.parseInt(data.subarray(idx, sp).toString("ascii"), 10);
		if (!Number.isInteger(len) || len <= 0 || idx + len > data.length) break;
		const record = data
			.subarray(sp + 1, idx + len)
			.toString("utf8")
			.replace(/\n$/u, "");
		if (record.startsWith("path=")) return record.slice("path=".length);
		idx += len;
	}
	return undefined;
}

function assertSafeArchiveEntryPath(rawPath: string): string[] {
	if (
		!rawPath ||
		rawPath.includes("\0") ||
		rawPath.includes("\\") ||
		rawPath.startsWith("/") ||
		/^[A-Za-z]:/u.test(rawPath) ||
		ENCODED_TRAVERSAL_RE.test(rawPath)
	) {
		throw new NshHostError("INVALID_PATH", `Unsafe path in science archive: ${rawPath}`);
	}
	const trimmed = rawPath.replace(/^\.\/+/u, "").replace(/\/+$/u, "");
	const parts = trimmed.split("/");
	if (parts.some((seg) => seg === ".." || /^[A-Za-z]:/u.test(seg))) {
		throw new NshHostError("INVALID_PATH", `Path traversal in science archive: ${rawPath}`);
	}
	return parts;
}

function resolveSkillFilePath(rawPath: string): { skillId: string; safeInner: string } | null {
	const parts = assertSafeArchiveEntryPath(rawPath);
	const skillsIdx = parts.indexOf("skills");
	if (skillsIdx < 0 || skillsIdx > 1 || skillsIdx + 2 >= parts.length) return null;
	const skillId = parts[skillsIdx + 1] ?? "";
	if (!SAFE_SKILL_SLUG_RE.test(skillId) || skillId.includes("..") || isPrototypeKey(skillId.toLowerCase())) {
		throw new NshHostError("INVALID_PATH", `Unsafe skill slug in archive: ${skillId}`);
	}
	const innerPath = parts.slice(skillsIdx + 2).join("/");
	if (!innerPath) return null;
	return { skillId, safeInner: assertSafeTreeRelativePath(innerPath) };
}

interface TarHeaderInfo {
	readonly size: number;
	readonly typeFlag: string;
	readonly rawPath: string;
	readonly data: Buffer;
	readonly nextOffset: number;
}

function readNextTarRecord(tar: Buffer, offset: number, overridePath?: string): TarHeaderInfo | null {
	const header = tar.subarray(offset, offset + TAR_BLOCK_SIZE);
	if (header.every((b) => b === 0)) return null;
	const dataStart = offset + TAR_BLOCK_SIZE;
	const size = parseTarOctal(header, 124, 12);
	const typeFlag = String.fromCharCode(header[156] ?? 0);
	const name = readTarString(header, 0, 100);
	const prefix = readTarString(header, 345, 155);
	const rawPath = overridePath ?? (prefix ? `${prefix}/${name}` : name);
	const dataEnd = dataStart + size;
	if (dataEnd > tar.length) {
		throw new NshHostError("INVALID_ARCHIVE", "Truncated science skills tar archive");
	}
	return {
		size,
		typeFlag,
		rawPath,
		data: tar.subarray(dataStart, dataEnd),
		nextOffset: dataStart + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE,
	};
}

function parseTarEntries(tar: Buffer): Map<string, Array<{ relativePath: string; content: Buffer }>> {
	const bySkill = new Map<string, Array<{ relativePath: string; content: Buffer }>>();
	let offset = 0;
	let entryCount = 0;
	let extractedFiles = 0;
	let extractedBytes = 0;
	let nextOverridePath: string | undefined;

	while (offset + TAR_BLOCK_SIZE <= tar.length) {
		const rec = readNextTarRecord(tar, offset, nextOverridePath);
		nextOverridePath = undefined;
		if (!rec) break;
		offset = rec.nextOffset;
		entryCount += 1;
		if (entryCount > MAX_TAR_ENTRIES) {
			throw new NshHostError("INVALID_ARCHIVE", "Science skills archive exceeds maximum tar entry count");
		}
		if (rec.typeFlag === "x") {
			nextOverridePath = parsePaxPath(rec.data);
			continue;
		}
		if (rec.typeFlag === "L") {
			nextOverridePath = rec.data.toString("utf8").replace(/\0+$/u, "");
			continue;
		}
		if (rec.typeFlag === "g" || rec.typeFlag === "5") {
			if (rec.typeFlag === "5" && rec.rawPath) assertSafeArchiveEntryPath(rec.rawPath);
			continue;
		}
		if (FORBIDDEN_TAR_TYPES.has(rec.typeFlag)) {
			throw new NshHostError("INVALID_PATH", `Forbidden tar entry type "${rec.typeFlag}": ${rec.rawPath}`);
		}
		if (rec.typeFlag !== "0" && rec.typeFlag !== "\0") continue;
		const resolved = resolveSkillFilePath(rec.rawPath);
		if (!resolved) continue;
		if (rec.size > MAX_SINGLE_TAR_FILE_BYTES) {
			throw new NshHostError("INVALID_ARCHIVE", `Archive file exceeds size limit: ${rec.rawPath}`);
		}
		extractedFiles += 1;
		extractedBytes += rec.size;
		if (extractedFiles > MAX_ARCHIVE_EXTRACTED_FILES || extractedBytes > MAX_ARCHIVE_EXTRACTED_BYTES) {
			throw new NshHostError("INVALID_ARCHIVE", "Archive extracted size or file count exceeds limit");
		}
		const list = bySkill.get(resolved.skillId) ?? [];
		list.push({ relativePath: resolved.safeInner, content: Buffer.from(rec.data) });
		bySkill.set(resolved.skillId, list);
	}
	return bySkill;
}

/**
 * Pure-JS safe POSIX ustar/PAX tar.gz extractor for `skills/<slug>/**` files.
 * Rejects symlinks, hardlinks, device nodes, FIFOs, path traversal, and oversized/truncated archives.
 */
export function extractSkillsFromTarGz(gzipped: Buffer): ReadonlyMap<string, readonly SafeSourceFile[]> {
	if (gzipped.byteLength > MAX_ARCHIVE_BYTES) {
		throw new NshHostError("INVALID_ARCHIVE", "Science skills archive exceeds maximum compressed size");
	}
	let tar: Buffer;
	try {
		tar = gunzipSync(gzipped, { maxOutputLength: MAX_TAR_BYTES });
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new NshHostError("INVALID_ARCHIVE", `Failed to decompress science skills archive: ${msg}`);
	}

	const bySkill = parseTarEntries(tar);
	const validated = new Map<string, readonly SafeSourceFile[]>();
	for (const [skillId, entries] of bySkill) {
		const checked = validateSourceTreeEntries(entries);
		if (checked.some((f) => f.relativePath === "SKILL.md")) {
			validated.set(skillId, checked);
		}
	}
	return validated;
}

export async function fetchScienceSkillsArchive(
	archiveFetcher?: ScienceArchiveFetcher,
	commitSha = SCIENCE_SKILLS_BASELINE_COMMIT,
): Promise<ReadonlyMap<string, readonly SafeSourceFile[]>> {
	const url = defaultScienceArchiveUrl(commitSha);
	const buf = archiveFetcher
		? await archiveFetcher(url)
		: (
				await fetchSafeHttpsBuffer(url, {
					maxBytes: MAX_ARCHIVE_BYTES,
					timeoutMs: 30_000,
					allowedHosts: ARCHIVE_ALLOWED_HOSTS,
				})
			).buffer;
	return extractSkillsFromTarGz(buf);
}
