import { createHash } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { createGunzip } from "node:zlib";
import { scanSkillMarkdown } from "../guards/skill-mcp-scanner.ts";
import {
	frontmatterField,
	isPermissiveLicense,
	type OfficialResearchSkillSource,
	resolveSkillLicense,
} from "./sources.ts";
import {
	archiveRelativePath,
	assertSafeTarRawPath,
	fallbackSkillName,
	hasHiddenSegment,
	headerRawPath,
	isIgnoredDotfile,
	isSkillMarkdownPath,
	parsePaxRecords,
	safeRelativePath,
	tarString,
} from "./tar-layout.ts";

export { archiveRelativePath, safeRelativePath };

export const MAX_EXTRACTED_BYTES = 150 * 1024 * 1024;
export const MAX_SINGLE_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_DECOMPRESSED_STREAM_BYTES = 512 * 1024 * 1024;
const MAX_SKILL_MD_BYTES = 2 * 1024 * 1024;
const MAX_META_BYTES = 1 * 1024 * 1024;

export interface DiscoveredSkill {
	name: string;
	path: string;
	license: string;
}

export interface ArchiveSkillScan {
	allowed: DiscoveredSkill[];
	excludedCount: number;
}

export interface StreamTarOptions {
	maxStreamBytes?: number;
	/** Strip the GitHub tarball's top-level root folder (default `true` for official packs). */
	stripTopLevel?: boolean;
	/** Reject PAX `linkpath=` records (required for strict full-archive extraction). */
	rejectPaxLinkPath?: boolean;
	/** Invoked for every non-metadata entry (including dirs/links) before body buffering. */
	onHeader?: (entry: TarEntry) => void;
}

interface TarEntry {
	relativePath: string;
	typeFlag: number;
	size: number;
}

interface TarParserState {
	buffer: Buffer;
	remaining: number;
	padding: number;
	currentSize: number;
	metaType: number | null;
	entry: TarEntry | null;
	collectBody: boolean;
	chunks: Buffer[];
	paxPath: string | null;
	gnuPath: string | null;
	eof: boolean;
}

function validateTarChecksum(header: Buffer): void {
	const raw = tarString(header, 148, 156).trim();
	if (!raw || !/^[0-7]+$/u.test(raw)) {
		throw new Error("Malformed tar header: invalid checksum field");
	}
	const expected = Number.parseInt(raw, 8);
	let unsignedSum = 0;
	let signedSum = 0;
	for (let i = 0; i < 512; i++) {
		const byte = i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
		unsignedSum += byte;
		signedSum += byte > 127 ? byte - 256 : byte;
	}
	if (expected !== unsignedSum && expected !== signedSum) {
		throw new Error("Malformed tar header: checksum mismatch");
	}
}

function tarSize(header: Buffer): number {
	const text = tarString(header, 124, 136).trim().replaceAll("\0", "");
	if (!text) return 0;
	if (!/^[0-7]+$/u.test(text)) {
		throw new Error(`Malformed tar header: invalid octal size "${text}"`);
	}
	const parsed = Number.parseInt(text, 8);
	if (!Number.isSafeInteger(parsed) || parsed < 0) {
		throw new Error("Malformed tar header: size out of range");
	}
	return parsed;
}

export const isRegularType = (typeFlag: number): boolean => typeFlag === 0 || typeFlag === 48;
export const isDirectoryType = (typeFlag: number): boolean => typeFlag === 53;
const isMetadataType = (typeFlag: number): boolean => typeFlag === 120 || typeFlag === 103 || typeFlag === 76;

async function finishTarBody(
	state: TarParserState,
	onEntry: (entry: TarEntry, body: Buffer | null) => Promise<void> | void,
	rejectPaxLinkPath: boolean,
): Promise<void> {
	if (state.metaType !== null) {
		const payload = Buffer.concat(state.chunks);
		if (state.metaType === 120) {
			const pax = parsePaxRecords(payload);
			if (rejectPaxLinkPath && pax.hasLinkPath) {
				throw new Error("Archive contains disallowed symbolic links or hardlinks");
			}
			state.paxPath = pax.path;
		} else if (state.metaType === 76) {
			state.gnuPath = payload.toString("utf8").replace(/\0.*$/u, "");
		}
		state.metaType = null;
		state.chunks = [];
		return;
	}
	if (!state.entry) return;
	const body = state.collectBody ? Buffer.concat(state.chunks) : null;
	await onEntry(state.entry, body);
	state.entry = null;
	state.collectBody = false;
	state.chunks = [];
}

function resolveTarEntryPath(rawPath: string, stripTopLevel: boolean): string | null {
	assertSafeTarRawPath(rawPath);
	if (stripTopLevel) return archiveRelativePath(rawPath);
	const full = safeRelativePath(rawPath.replace(/\/+$/u, ""));
	if (!full) throw new Error(`Unsafe archive path: ${rawPath}`);
	return full;
}

async function consumeTarHeader(
	state: TarParserState,
	header: Buffer,
	shouldReadBody: (entry: TarEntry) => boolean,
	onEntry: (entry: TarEntry, body: Buffer | null) => Promise<void> | void,
	opts: Required<Pick<StreamTarOptions, "stripTopLevel" | "rejectPaxLinkPath">> & {
		onHeader?: (entry: TarEntry) => void;
	},
): Promise<boolean> {
	if (header.every((byte) => byte === 0)) {
		state.eof = true;
		state.buffer = Buffer.alloc(0);
		return false;
	}
	validateTarChecksum(header);
	const typeFlag = header[156] ?? 0;
	const size = tarSize(header);
	state.currentSize = size;
	state.remaining = size;
	state.padding = 0;
	state.chunks = [];
	if (isMetadataType(typeFlag)) {
		if (size > MAX_META_BYTES) {
			throw new Error("Malformed tar header: extended metadata exceeds size limit");
		}
		state.metaType = typeFlag;
		state.entry = null;
		state.collectBody = false;
		if (size === 0) await finishTarBody(state, onEntry, opts.rejectPaxLinkPath);
		return true;
	}
	const rawPath = headerRawPath(header, state.paxPath, state.gnuPath);
	state.paxPath = null;
	state.gnuPath = null;
	const relativePath = resolveTarEntryPath(rawPath, opts.stripTopLevel);
	if (!relativePath) {
		state.entry = null;
		state.collectBody = false;
		return true;
	}
	const entry: TarEntry = { relativePath, typeFlag, size };
	opts.onHeader?.(entry);
	state.entry = entry;
	state.collectBody = isRegularType(typeFlag) && shouldReadBody(entry);
	if (size === 0) await finishTarBody(state, onEntry, opts.rejectPaxLinkPath);
	return true;
}

async function drainTarBuffer(
	state: TarParserState,
	shouldReadBody: (entry: TarEntry) => boolean,
	onEntry: (entry: TarEntry, body: Buffer | null) => Promise<void> | void,
	opts: Required<Pick<StreamTarOptions, "stripTopLevel" | "rejectPaxLinkPath">> & {
		onHeader?: (entry: TarEntry) => void;
	},
): Promise<void> {
	while (!state.eof) {
		if (state.remaining > 0) {
			const take = Math.min(state.remaining, state.buffer.length);
			if (!take) break;
			if (state.collectBody || state.metaType !== null) state.chunks.push(state.buffer.subarray(0, take));
			state.buffer = state.buffer.subarray(take);
			state.remaining -= take;
			if (state.remaining === 0) {
				const completed = state.currentSize;
				await finishTarBody(state, onEntry, opts.rejectPaxLinkPath);
				state.padding = (512 - (completed % 512)) % 512;
			}
			continue;
		}
		if (state.padding > 0) {
			const take = Math.min(state.padding, state.buffer.length);
			if (!take) break;
			state.buffer = state.buffer.subarray(take);
			state.padding -= take;
			continue;
		}
		if (state.buffer.length < 512) break;
		const header = state.buffer.subarray(0, 512);
		state.buffer = state.buffer.subarray(512);
		if (!(await consumeTarHeader(state, header, shouldReadBody, onEntry, opts))) break;
	}
}

export async function streamTarEntries(
	archivePath: string,
	shouldReadBody: (entry: TarEntry) => boolean,
	onEntry: (entry: TarEntry, body: Buffer | null) => Promise<void> | void,
	optionsOrMaxBytes: number | StreamTarOptions = MAX_DECOMPRESSED_STREAM_BYTES,
): Promise<void> {
	const rawOpts =
		typeof optionsOrMaxBytes === "number" ? { maxStreamBytes: optionsOrMaxBytes } : optionsOrMaxBytes;
	const maxStreamBytes = rawOpts.maxStreamBytes ?? MAX_DECOMPRESSED_STREAM_BYTES;
	const opts = {
		stripTopLevel: rawOpts.stripTopLevel ?? true,
		rejectPaxLinkPath: rawOpts.rejectPaxLinkPath ?? false,
		onHeader: rawOpts.onHeader,
	};
	const state: TarParserState = {
		buffer: Buffer.alloc(0),
		remaining: 0,
		padding: 0,
		currentSize: 0,
		metaType: null,
		entry: null,
		collectBody: false,
		chunks: [],
		paxPath: null,
		gnuPath: null,
		eof: false,
	};
	const source = createReadStream(archivePath);
	const gunzip = createGunzip();
	source.on("error", (err) => {
		gunzip.destroy(err);
	});
	source.pipe(gunzip);
	let streamedBytes = 0;
	try {
		for await (const chunk of gunzip) {
			if (state.eof) break;
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			streamedBytes += buf.length;
			if (streamedBytes > maxStreamBytes) {
				throw new Error("Malformed tar archive: decompressed stream exceeds size limit");
			}
			state.buffer = Buffer.concat([state.buffer, buf]);
			await drainTarBuffer(state, shouldReadBody, onEntry, opts);
			if (state.eof) break;
		}
	} finally {
		source.destroy();
		gunzip.destroy();
	}
	if (state.remaining > 0 || state.metaType !== null || state.buffer.length > 0) {
		throw new Error("Malformed tar archive: unexpected end of stream");
	}
	await finishTarBody(state, onEntry, opts.rejectPaxLinkPath);
}

/** Pass 1: discover SKILL.md entries in the archive and filter live by permissive license allowlist. */
export async function scanArchiveSkills(
	archivePath: string,
	source: OfficialResearchSkillSource,
): Promise<ArchiveSkillScan> {
	const allowed: DiscoveredSkill[] = [];
	const excludedNames = new Set(source.excludedSkillNames ?? []);
	let excludedCount = 0;
	await streamTarEntries(
		archivePath,
		(entry) => {
			if (!isSkillMarkdownPath(entry.relativePath, source)) return false;
			if (hasHiddenSegment(entry.relativePath)) {
				throw new Error(`${source.id}: hidden skill path refused (${entry.relativePath})`);
			}
			if (entry.size > MAX_SKILL_MD_BYTES) {
				throw new Error(`${source.id}: SKILL.md exceeds size limit (${entry.relativePath})`);
			}
			return true;
		},
		(entry, body) => {
			if (!isSkillMarkdownPath(entry.relativePath, source)) return;
			if (hasHiddenSegment(entry.relativePath)) {
				throw new Error(`${source.id}: hidden skill path refused (${entry.relativePath})`);
			}
			if (!isRegularType(entry.typeFlag)) {
				throw new Error(`${source.id}: non-regular SKILL.md refused (${entry.relativePath})`);
			}
			const text = (body ?? Buffer.alloc(0)).toString("utf8");
			const license = resolveSkillLicense(text, source.defaultLicense);
			if (
				!isPermissiveLicense(license) ||
				scanSkillMarkdown(text, `${source.id}:${entry.relativePath}`).blocked
			) {
				excludedCount += 1;
				return;
			}
			const name = frontmatterField(text, "name") ?? fallbackSkillName(entry.relativePath);
			if (excludedNames.has(name)) {
				excludedCount += 1;
				return;
			}
			allowed.push({ name, path: entry.relativePath, license });
		},
	);
	allowed.sort((a, b) => a.path.localeCompare(b.path));
	return { allowed, excludedCount };
}

/** Pass 2: extract license files and allowed skill folders into `stageDir`, returning SHA-256 hashes. */
export async function extractAllowedPack(
	archivePath: string,
	source: OfficialResearchSkillSource,
	allowedSkills: readonly DiscoveredSkill[],
	stageDir: string,
): Promise<Record<string, string>> {
	const licenseSet = new Set(source.licenseFiles);
	const prefixes = allowedSkills.map((skill) => `${dirname(skill.path)}/`);
	const matches = (rel: string): boolean => licenseSet.has(rel) || prefixes.some((p) => rel.startsWith(p));
	const hashes: Record<string, string> = {};
	const seen = new Set<string>();
	let extractedBytes = 0;
	await streamTarEntries(
		archivePath,
		(entry) => {
			if (!matches(entry.relativePath)) return false;
			if (isIgnoredDotfile(entry.relativePath)) return false;
			if (!licenseSet.has(entry.relativePath) && hasHiddenSegment(entry.relativePath)) {
				throw new Error(`${source.id}: hidden archive path refused (${entry.relativePath})`);
			}
			if (entry.size > MAX_SINGLE_FILE_BYTES) {
				throw new Error(`${source.id}: archive file exceeds 32 MB limit (${entry.relativePath})`);
			}
			if (extractedBytes + entry.size > MAX_EXTRACTED_BYTES) {
				throw new Error(`${source.id}: extracted files exceed size limit`);
			}
			return true;
		},
		async (entry, body) => {
			if (!matches(entry.relativePath)) return;
			if (!isDirectoryType(entry.typeFlag) && !isRegularType(entry.typeFlag)) {
				throw new Error(`${source.id}: non-regular file refused (${entry.relativePath})`);
			}
			if (isIgnoredDotfile(entry.relativePath) && isRegularType(entry.typeFlag)) return;
			if (!licenseSet.has(entry.relativePath) && hasHiddenSegment(entry.relativePath)) {
				throw new Error(`${source.id}: hidden archive path refused (${entry.relativePath})`);
			}
			if (isDirectoryType(entry.typeFlag)) return;
			const lowered = entry.relativePath.toLowerCase();
			if (seen.has(lowered)) throw new Error(`${source.id}: duplicate archive path (${entry.relativePath})`);
			seen.add(lowered);
			const bytes = body ?? Buffer.alloc(0);
			extractedBytes += bytes.length;
			if (extractedBytes > MAX_EXTRACTED_BYTES)
				throw new Error(`${source.id}: extracted files exceed size limit`);
			const target = join(stageDir, ...entry.relativePath.split("/"));
			await fs.mkdir(dirname(target), { recursive: true });
			await fs.writeFile(target, bytes, { flag: "wx" });
			hashes[entry.relativePath] = createHash("sha256").update(bytes).digest("hex");
		},
	);
	for (const required of [...source.licenseFiles, ...allowedSkills.map((skill) => skill.path)]) {
		if (!hashes[required]) throw new Error(`${source.id}: missing ${required} in archive`);
	}
	return hashes;
}
