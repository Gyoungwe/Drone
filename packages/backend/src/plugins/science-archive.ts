import { gunzipSync } from "node:zlib";
import { isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { fetchSafeHttpsBuffer } from "../nsh-host/handlers/skills-fetch";
import { NshHostError } from "../nsh-host/types";
import { SCIENCE_SKILLS_COMMIT, SCIENCE_SKILLS_REPO } from "./science-packs";
import { assertSafeTreeRelativePath, type SafeSourceFile, validateSourceTreeEntries } from "./source-tree";

export type ScienceArchiveFetcher = (archiveUrl: string) => Promise<Buffer>;

const SAFE_SKILL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_TAR_BYTES = 64 * 1024 * 1024;
const TAR_BLOCK_SIZE = 512;
const ARCHIVE_ALLOWED_HOSTS = ["codeload.github.com", "github.com"] as const;

export function defaultScienceArchiveUrl(): string {
	return `https://codeload.github.com/${SCIENCE_SKILLS_REPO}/tar.gz/${SCIENCE_SKILLS_COMMIT}`;
}

function readTarString(buf: Buffer, offset: number, length: number): string {
	const end = buf.indexOf(0, offset);
	const sliceEnd = end >= offset && end < offset + length ? end : offset + length;
	return buf.subarray(offset, sliceEnd).toString("utf8");
}

function parseTarOctal(buf: Buffer, offset: number, length: number): number {
	const raw = readTarString(buf, offset, length).trim().replaceAll(/\0/gu, "");
	if (!raw) return 0;
	const parsed = Number.parseInt(raw, 8);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parsePaxPath(data: Buffer): string | undefined {
	const text = data.toString("utf8");
	let idx = 0;
	while (idx < text.length) {
		const sp = text.indexOf(" ", idx);
		if (sp <= idx) break;
		const len = Number.parseInt(text.slice(idx, sp), 10);
		if (!Number.isInteger(len) || len <= 0 || idx + len > text.length) break;
		const record = text.slice(sp + 1, idx + len).replace(/\n$/u, "");
		if (record.startsWith("path=")) return record.slice("path=".length);
		idx += len;
	}
	return undefined;
}

/**
 * Pure-JS safe POSIX ustar/PAX tar.gz extractor for `skills/<slug>/**` files.
 * Rejects symlinks, hardlinks, path traversal, and oversized archives.
 */
export function extractSkillsFromTarGz(gzipped: Buffer): ReadonlyMap<string, readonly SafeSourceFile[]> {
	let tar: Buffer;
	try {
		tar = gunzipSync(gzipped, { maxOutputLength: MAX_TAR_BYTES });
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new NshHostError("INVALID_ARCHIVE", `Failed to decompress science skills archive: ${msg}`);
	}

	const bySkill = new Map<string, Array<{ relativePath: string; content: Buffer }>>();
	let offset = 0;
	let nextPaxPath: string | undefined;
	let nextLongPath: string | undefined;

	while (offset + TAR_BLOCK_SIZE <= tar.length) {
		const header = tar.subarray(offset, offset + TAR_BLOCK_SIZE);
		if (header.every((b) => b === 0)) break;
		offset += TAR_BLOCK_SIZE;

		const size = parseTarOctal(header, 124, 12);
		const typeFlag = String.fromCharCode(header[156] ?? 0);
		const name = readTarString(header, 0, 100);
		const prefix = readTarString(header, 345, 155);
		const rawPath = nextPaxPath ?? nextLongPath ?? (prefix ? `${prefix}/${name}` : name);
		nextPaxPath = undefined;
		nextLongPath = undefined;

		const dataEnd = offset + size;
		if (dataEnd > tar.length) break;
		const data = tar.subarray(offset, dataEnd);
		offset += Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;

		if (typeFlag === "x") {
			nextPaxPath = parsePaxPath(data);
			continue;
		}
		if (typeFlag === "L") {
			nextLongPath = data.toString("utf8").replace(/\0+$/u, "");
			continue;
		}
		// Only accept regular files ('0' or '\0'); ignore directories, symlinks, hardlinks, special files.
		if (typeFlag !== "0" && typeFlag !== "\0") continue;

		const parts = rawPath.replace(/^\.\/+/u, "").split("/");
		// GitHub tarballs have a single top-level directory `<repo>-<sha>/skills/<slug>/...`
		const skillsIdx = parts.indexOf("skills");
		if (skillsIdx < 0 || skillsIdx + 2 >= parts.length) continue;
		const skillId = parts[skillsIdx + 1] ?? "";
		if (
			!SAFE_SKILL_SLUG_RE.test(skillId) ||
			skillId.includes("..") ||
			isPrototypeKey(skillId.toLowerCase())
		) {
			continue;
		}
		const innerPath = parts.slice(skillsIdx + 2).join("/");
		if (!innerPath) continue;
		try {
			const safeInner = assertSafeTreeRelativePath(innerPath);
			const list = bySkill.get(skillId) ?? [];
			list.push({ relativePath: safeInner, content: Buffer.from(data) });
			bySkill.set(skillId, list);
		} catch {
			// Skip unsafe or unsupported paths inside the archive.
		}
	}

	const validated = new Map<string, readonly SafeSourceFile[]>();
	for (const [skillId, entries] of bySkill) {
		try {
			const checked = validateSourceTreeEntries(entries);
			if (checked.some((f) => f.relativePath === "SKILL.md")) {
				validated.set(skillId, checked);
			}
		} catch {
			// Skip individual malformed skills without poisoning the whole archive.
		}
	}
	return validated;
}

export async function fetchScienceSkillsArchive(
	archiveFetcher?: ScienceArchiveFetcher,
): Promise<ReadonlyMap<string, readonly SafeSourceFile[]>> {
	const url = defaultScienceArchiveUrl();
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
