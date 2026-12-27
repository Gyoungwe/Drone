import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { atomicWriteFile, renameWithWinRetry } from "@gyoungwe/drone-contracts/atomic-write";
import { NshHostError } from "../types";
import { assertNoSymlinkAncestors, isWithinDirectory } from "./settings-guards";
import { fetchSafeHttpsBuffer, isSafeGitRef, type SafeFetchOptions, safeJsonParse } from "./skills-fetch";
import * as sec from "./skills-security";
import * as slidesPaths from "./slides-runtime-paths";

export const PPT_MASTER_REPO = "hugohe3/ppt-master";
export const PPT_MASTER_SKILL_SLUG = "ppt-master";
export const SLIDES_ALLOWED_DOWNLOAD_HOSTS = ["github.com", "api.github.com", "codeload.github.com"] as const;
export const MAX_ARCHIVE_DOWNLOAD_BYTES = 64 * 1024 * 1024;
export const MAX_EXTRACTED_FILES = 32_768;
export const MAX_EXTRACTED_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_EXTRACTED_TOTAL_BYTES = 192 * 1024 * 1024;
export const MAX_GUNZIP_BYTES = 256 * 1024 * 1024;
export const SLIDE_VENV_DENYLIST = new Set(
	"pymupdf,fitz,pymupdf-fonts,pymupdfb,rapidocr,rapidocr-onnxruntime,flask,werkzeug".split(","),
);

export interface SlideUpstreamLock {
	readonly version: 1;
	readonly repo: string;
	readonly ref: string;
	readonly commitSha: string | null;
	readonly installedAt: string;
	readonly tarballSha256: string;
	readonly requirementsSha256: string | null;
	readonly filteredReqSha256: string | null;
	readonly filteredPackages: readonly string[];
	readonly guardPresent: boolean;
}

export interface ExtractedArchiveFile {
	readonly relativePath: string;
	readonly content: Buffer;
	readonly mode: number;
}
export interface TarExtractLimits {
	readonly maxFiles?: number;
	readonly maxFileBytes?: number;
	readonly maxTotalBytes?: number;
	readonly maxGunzipBytes?: number;
}
export interface StagedVerifyMeta {
	readonly requirementsSha256: string | null;
	readonly filteredReqSha256: string | null;
	readonly filteredPackages: readonly string[];
	readonly guardPresent: boolean;
}

const HEX_SHA_RE = /^[0-9a-f]{40}$/iu;
const DENYLIST_TOKEN_RE =
	/\b(?:pymupdf\w*|fitz|rapidocr(?:[-_.]?onnxruntime)?|flask(?:[-_.]?[a-z0-9]+)?|werkzeug)\b/iu;
const UNSAFE_REQ_LINE_RE = /:\/\/|git\+|[\\/]|^-/u;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const EXCL_WRITE = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NOFOLLOW | NONBLOCK;
const WRITE_CONCURRENCY = 32;
const BINARY_MEDIA_EXTS = new Set(
	".wav,.png,.jpg,.jpeg,.gif,.webp,.ico,.bmp,.ttf,.otf,.woff,.woff2,.mp3,.mp4,.pptx,.pdf".split(","),
);
const SVG_SUSPICIOUS_RE =
	/<\s*(?:script\b|foreignObject\b|\/?\s*system\s*>)|\b(?:on(?:load|error)\s*=|(?:java|vb)script:|eval\s*\(|ignore\b|disregard\b|override\b|exfiltrate\b|steal\b|leak\b|curl\b|wget\b|do\s+not\s+tell\b|hide\s+this\b|conceal\s+from\b)|[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]|[\u{e0000}-\u{e007f}]/iu;
const hasUtf16Bom = (b: Buffer) =>
	b.byteLength >= 2 && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff));

export function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
}

export function normalizeRequirementName(rawLine: string): string | null {
	const clean = (rawLine.split("#", 1)[0]?.trim() ?? "").split(";", 1)[0]?.trim() ?? "";
	if (!clean || clean.startsWith("-")) return null;
	const hit = /^([A-Za-z0-9][A-Za-z0-9._-]*)/u.exec(clean)?.[1];
	return hit ? hit.toLowerCase().replaceAll(/[-_.]+/gu, "-") : null;
}

export function filterRequirementsTxt(raw: string) {
	const joined = raw.replaceAll("\r\n", "\n").replaceAll("\\\n", "");
	const keptLines: string[] = [];
	const removed = new Set<string>();
	for (const line of joined.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const noComment = trimmed.split("#", 1)[0]?.trim() ?? "";
		if (!noComment) continue;
		const normalized = normalizeRequirementName(noComment);
		if (normalized && SLIDE_VENV_DENYLIST.has(normalized)) {
			removed.add(normalized);
			continue;
		}
		const tokenHit = DENYLIST_TOKEN_RE.exec(noComment)?.[0];
		if (tokenHit) {
			removed.add(tokenHit.toLowerCase().replaceAll(/[-_.]+/gu, "-"));
			continue;
		}
		if (!normalized || UNSAFE_REQ_LINE_RE.test(noComment)) {
			removed.add("unsafe-spec");
			continue;
		}
		keptLines.push(noComment);
	}
	return {
		filteredText: keptLines.length > 0 ? `${keptLines.join("\n")}\n` : "",
		keptLines,
		removedPackages: [...removed].sort(),
	};
}

const readTarStr = (buf: Buffer, start: number, end: number) => {
	const nul = buf.indexOf(0, start);
	return buf.subarray(start, nul === -1 || nul > end ? end : nul).toString("utf8");
};

function readTarNum(buf: Buffer, start: number, len: number): number {
	if (((buf[start] ?? 0) & 0x80) !== 0) {
		let val = 0;
		for (let i = 1; i < len; i++) val = val * 256 + (buf[start + i] ?? 0);
		return val;
	}
	const raw = readTarStr(buf, start, start + len).trim();
	const parsed = raw ? Number.parseInt(raw, 8) : 0;
	if (!Number.isFinite(parsed) || parsed < 0) fail("INVALID_ARCHIVE", `Invalid tar number: ${raw}`);
	return parsed;
}

function parsePax(data: Buffer): { path?: string; size?: number } {
	const out: { path?: string; size?: number } = {};
	for (const line of data.toString("utf8").split("\n")) {
		const m = /^\d+ (path|size)=(.+)$/u.exec(line);
		if (m?.[1] === "path") out.path = m[2];
		else if (m?.[1] === "size") {
			const raw = m[2] ?? "";
			const parsed = /^\d+$/u.test(raw) ? Number.parseInt(raw, 10) : -1;
			if (!Number.isSafeInteger(parsed) || parsed < 0) fail("INVALID_ARCHIVE", `Invalid PAX size: ${raw}`);
			out.size = parsed;
		}
	}
	return out;
}

function validateTarPath(rawPath: string): string | null {
	if (!rawPath || rawPath.includes("\0") || sec.hasControlChars(rawPath)) {
		fail("INVALID_ARCHIVE", "Archive path contains control or NUL characters");
	}
	if (/^(?:\/|\\|[A-Za-z]:)|\\/u.test(rawPath)) {
		fail("INVALID_ARCHIVE", `Refused absolute or backslash archive path: ${rawPath}`);
	}
	const parts = (rawPath.startsWith("./") ? rawPath.slice(2) : rawPath).split("/").filter(Boolean);
	if (parts.includes("..") || parts.includes(".")) {
		fail("INVALID_ARCHIVE", `Refused traversal segment in archive path: ${rawPath}`);
	}
	return parts.length >= 4 && parts[1] === "skills" && parts[2] === PPT_MASTER_SKILL_SLUG
		? parts.slice(3).join("/")
		: null;
}

export function extractPptMasterTarGz(tarGz: Buffer, limits: TarExtractLimits = {}): ExtractedArchiveFile[] {
	const maxFiles = limits.maxFiles ?? MAX_EXTRACTED_FILES;
	const maxFileBytes = limits.maxFileBytes ?? MAX_EXTRACTED_FILE_BYTES;
	const maxTotalBytes = limits.maxTotalBytes ?? MAX_EXTRACTED_TOTAL_BYTES;
	const maxGunzipBytes =
		limits.maxGunzipBytes ?? Math.max(MAX_GUNZIP_BYTES, maxTotalBytes + 16 * 1024 * 1024);
	let tar: Buffer;
	try {
		tar = gunzipSync(tarGz, { maxOutputLength: maxGunzipBytes });
	} catch {
		fail("INVALID_ARCHIVE", "Failed to decompress ppt-master tar.gz archive");
	}
	const files: ExtractedArchiveFile[] = [];
	let totalBytes = 0;
	let nextPax: { path?: string; size?: number } | null = null;
	let nextLongName: string | null = null;
	for (let offset = 0; offset + 512 <= tar.byteLength; ) {
		const prevOffset = offset;
		const hdr = tar.subarray(offset, offset + 512);
		offset += 512;
		if (hdr.every((b) => b === 0)) break;
		const type = String.fromCharCode(hdr[156] ?? 0);
		const size = nextPax?.size ?? readTarNum(hdr, 124, 12);
		if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.byteLength) {
			fail("INVALID_ARCHIVE", "Invalid or truncated tar entry");
		}
		const payload = tar.subarray(offset, offset + size);
		offset += Math.ceil(size / 512) * 512;
		if (offset <= prevOffset) fail("INVALID_ARCHIVE", "Non-monotonic tar offset");
		if (type === "x" || type === "g") {
			nextPax = type === "x" ? parsePax(payload) : null;
			continue;
		}
		if (type === "L") {
			nextLongName = readTarStr(payload, 0, payload.byteLength);
			continue;
		}
		const prefix = readTarStr(hdr, 345, 500);
		const name = readTarStr(hdr, 0, 100);
		const entryPath = nextLongName ?? nextPax?.path ?? (prefix ? `${prefix}/${name}` : name);
		const mode = readTarNum(hdr, 100, 8) || 0o644;
		nextPax = null;
		nextLongName = null;
		if (type === "1" || type === "2") fail("INVALID_ARCHIVE", `Refused symlink/hardlink: ${entryPath}`);
		if (type === "5") {
			validateTarPath(entryPath);
			continue;
		}
		if (type !== "0" && type !== "\0") continue;
		const relPath = validateTarPath(entryPath);
		if (!relPath) continue;
		if (files.length >= maxFiles) fail("ARCHIVE_TOO_LARGE", `Archive exceeds max file count (${maxFiles})`);
		if (size > maxFileBytes)
			fail("ARCHIVE_TOO_LARGE", `File ${relPath} exceeds max file size (${maxFileBytes})`);
		totalBytes += size;
		if (totalBytes > maxTotalBytes)
			fail("ARCHIVE_TOO_LARGE", `Archive exceeds max total size (${maxTotalBytes})`);
		const safePath = slidesPaths.assertSafePptMasterRelativePath(relPath);
		files.push({ relativePath: safePath, content: Buffer.from(payload), mode });
	}
	slidesPaths.assertUniquePptMasterArchivePaths(files.map((f) => f.relativePath));
	if (!files.some((f) => f.relativePath === "SKILL.md"))
		fail("INVALID_ARCHIVE", "Missing skills/ppt-master/SKILL.md");
	return files;
}

const fetchGithub = (url: string, maxBytes: number, opts: SafeFetchOptions) =>
	fetchSafeHttpsBuffer(url, {
		...opts,
		allowedHosts: SLIDES_ALLOWED_DOWNLOAD_HOSTS,
		maxBytes,
		timeoutMs: opts.timeoutMs ?? 60_000,
		accept: "application/vnd.github+json",
	});

export async function resolveLatestPptMasterCommit(
	ref = "main",
	opts: SafeFetchOptions = {},
): Promise<string | null> {
	const cleanRef = ref.trim() || "main";
	if (!isSafeGitRef(cleanRef)) fail("INVALID_ARGS", `Invalid git ref: ${cleanRef}`);
	if (HEX_SHA_RE.test(cleanRef)) return cleanRef.toLowerCase();
	const url = `https://api.github.com/repos/${PPT_MASTER_REPO}/commits/${encodeURIComponent(cleanRef)}`;
	const { buffer } = await fetchGithub(url, 512 * 1024, opts);
	const parsed = safeJsonParse<{ sha?: unknown }>(buffer.toString("utf8"));
	return typeof parsed.sha === "string" && HEX_SHA_RE.test(parsed.sha) ? parsed.sha.toLowerCase() : null;
}

export async function downloadPptMasterArchive(ref = "main", opts: SafeFetchOptions = {}) {
	const cleanRef = ref.trim() || "main";
	if (!isSafeGitRef(cleanRef)) fail("INVALID_ARGS", `Invalid git ref: ${cleanRef}`);
	const commitSha = await resolveLatestPptMasterCommit(cleanRef, opts).catch(() => null);
	const encodedRef = (commitSha ?? cleanRef).split("/").map(encodeURIComponent).join("/");
	const url = `https://api.github.com/repos/${PPT_MASTER_REPO}/tarball/${encodedRef}`;
	const { buffer } = await fetchGithub(url, MAX_ARCHIVE_DOWNLOAD_BYTES, opts);
	return { buffer, commitSha, ref: cleanRef, tarballSha256: sec.sha256Hex(buffer) };
}

export function findAttributionGuardPath(skillDir: string): string | null {
	for (const rel of ["scripts/attribution_guard.py", "attribution_guard.py"]) {
		const candidate = resolve(skillDir, rel);
		if (fs.existsSync(candidate) && !fs.lstatSync(candidate).isSymbolicLink()) return candidate;
	}
	return null;
}

async function ensureDirOnce(dir: string, root: string, createdDirs: Set<string>): Promise<void> {
	if (createdDirs.has(dir)) return;
	await mkdir(dir, { recursive: true, mode: 0o755 });
	for (let cur = dir; cur !== root && !createdDirs.has(cur); cur = dirname(cur)) {
		createdDirs.add(cur);
		if (dirname(cur) === cur) break;
	}
}

async function writeVerbatimNoFollow(filePath: string, content: Buffer, mode: number): Promise<string> {
	const fileMode = (mode & 0o111) !== 0 ? 0o755 : 0o644;
	const fh = await open(filePath, EXCL_WRITE, fileMode);
	try {
		await fh.writeFile(content);
		if (process.platform !== "win32") await fh.chmod(fileMode);
		const st = await fh.stat();
		if (!st.isFile() || st.size !== content.byteLength)
			fail("WRITE_VERIFY_FAILED", `Write verification failed for ${filePath}`);
	} finally {
		await fh.close();
	}
	return sec.sha256Hex(content);
}

async function writeStagedFiles(
	stagingDir: string,
	files: readonly ExtractedArchiveFile[],
): Promise<string[]> {
	const createdDirs = new Set<string>([stagingDir]);
	const dests = files.map((file) => {
		const dest = resolve(stagingDir, file.relativePath);
		if (!isWithinDirectory(dest, stagingDir)) fail("INVALID_PATH", "Staged path escape");
		return dest;
	});
	for (const dest of dests) await ensureDirOnce(dirname(dest), stagingDir, createdDirs);
	const hashes = new Array<string>(files.length);
	let nextIdx = 0;
	await Promise.all(
		Array.from({ length: Math.min(WRITE_CONCURRENCY, files.length) }, async () => {
			while (nextIdx < files.length) {
				const idx = nextIdx++;
				const [file, dest] = [files[idx], dests[idx]];
				if (file && dest) hashes[idx] = await writeVerbatimNoFollow(dest, file.content, file.mode);
			}
		}),
	);
	return hashes;
}

function selectFilesForSecurityScan(files: readonly ExtractedArchiveFile[], hashes: readonly string[]) {
	const selected = [];
	for (let i = 0; i < files.length; i++) {
		const f = files[i];
		if (!f) continue;
		const ext = extname(f.relativePath).toLowerCase();
		const text = sec.isTextBuffer(f.content);
		const exec = sec.isExecutableScriptPath(f.relativePath) || sec.hasShebangHeader(f.content);
		if (!exec && !text && BINARY_MEDIA_EXTS.has(ext)) continue;
		if (!exec && ext === ".svg" && text && !hasUtf16Bom(f.content) && !f.content.includes(0)) {
			if (!SVG_SUSPICIOUS_RE.test(f.content.toString("utf8"))) continue;
		}
		selected.push({
			relativePath: slidesPaths.toSecurityScanAliasPath(f.relativePath, i),
			content: f.content,
			sizeBytes: f.content.byteLength,
			sha256: hashes[i] ?? sec.sha256Hex(f.content),
			isText: text,
		});
	}
	return selected;
}

export async function installPptMasterAtomically(opts: {
	readonly skillsRoot: string;
	readonly skillDir: string;
	readonly lockPath: string;
	readonly files: readonly ExtractedArchiveFile[];
	readonly ref: string;
	readonly commitSha: string | null;
	readonly tarballSha256: string;
	readonly onStaged: (stagingDir: string) => Promise<StagedVerifyMeta>;
}): Promise<{ readonly skillDir: string; readonly lock: SlideUpstreamLock; readonly warnings: number }> {
	await mkdir(opts.skillsRoot, { recursive: true });
	await assertNoSymlinkAncestors(opts.skillsRoot);
	const existing = fs.lstatSync(opts.skillDir, { throwIfNoEntry: false });
	if (existing?.isSymbolicLink() || (existing && !existing.isDirectory())) {
		fail("INVALID_PATH", "Refused symlink or non-directory at ppt-master skill path");
	}
	const stagingDir = join(opts.skillsRoot, `.${PPT_MASTER_SKILL_SLUG}.staging.${randomUUID()}`);
	const backupDir = join(opts.skillsRoot, `.${PPT_MASTER_SKILL_SLUG}.bak.${randomUUID()}`);
	let movedToBackup = false;
	let swapped = false;
	try {
		await mkdir(stagingDir, { recursive: true, mode: 0o755 });
		const hashes = await writeStagedFiles(stagingDir, opts.files);
		const findings = sec.scanBundleSecurity(selectFilesForSecurityScan(opts.files, hashes));
		const meta = await opts.onStaged(stagingDir);
		if (fs.lstatSync(opts.skillDir, { throwIfNoEntry: false })) {
			await renameWithWinRetry(opts.skillDir, backupDir);
			movedToBackup = true;
		}
		await renameWithWinRetry(stagingDir, opts.skillDir);
		swapped = true;
		const lock: SlideUpstreamLock = {
			version: 1,
			repo: PPT_MASTER_REPO,
			ref: opts.ref,
			commitSha: opts.commitSha,
			installedAt: new Date().toISOString(),
			tarballSha256: opts.tarballSha256,
			...meta,
		};
		await atomicWriteFile(opts.lockPath, `${JSON.stringify(lock, null, "\t")}\n`, {
			mode: 0o600,
			dirMode: 0o700,
		});
		if (movedToBackup) await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
		return { skillDir: opts.skillDir, lock, warnings: findings.length };
	} catch (error) {
		await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
		if (movedToBackup && !swapped && !fs.lstatSync(opts.skillDir, { throwIfNoEntry: false })) {
			await renameWithWinRetry(backupDir, opts.skillDir).catch(() => undefined);
		}
		throw error;
	}
}
