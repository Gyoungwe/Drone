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

export const MAX_EXTRACTED_BYTES = 150 * 1024 * 1024;
export const MAX_SINGLE_FILE_BYTES = 32 * 1024 * 1024;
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

export function safeRelativePath(raw: string): string | null {
	if (!raw || raw.startsWith("/") || raw.includes("\\") || raw.includes(":") || raw.includes("\0"))
		return null;
	const parts = raw.split("/").filter((part) => part.length > 0);
	if (!parts.length || parts.some((part) => part === "." || part === "..")) return null;
	return parts.join("/");
}

export function archiveRelativePath(raw: string): string | null {
	if (!raw || raw.startsWith("/") || raw.includes("\\") || raw.includes(":") || raw.includes("\0"))
		return null;
	const parts = raw.replace(/\/+$/u, "").split("/");
	if (parts.some((part) => !part || part === "." || part === "..") || parts.length < 2) return null;
	return safeRelativePath(parts.slice(1).join("/"));
}

const hasHiddenSegment = (rel: string): boolean => rel.split("/").some((part) => part.startsWith("."));
const IGNORED_VCS_DOTFILES = new Set([".gitattributes", ".gitignore", ".DS_Store", ".editorconfig"]);
const isIgnoredDotfile = (rel: string): boolean => {
	const parts = rel.split("/");
	const base = parts.at(-1);
	if (!base || !IGNORED_VCS_DOTFILES.has(base)) return false;
	return !parts.slice(0, -1).some((part) => part.startsWith("."));
};

function tarString(header: Buffer, start: number, end: number): string {
	return header.subarray(start, end).toString("utf8").replace(/\0.*$/u, "");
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

function parsePaxPath(payload: Buffer): string | null {
	let offset = 0;
	while (offset < payload.length) {
		const space = payload.indexOf(0x20, offset);
		if (space < 0) break;
		const lenText = payload.subarray(offset, space).toString("ascii");
		if (!/^\d+$/u.test(lenText)) break;
		const len = Number.parseInt(lenText, 10);
		if (!Number.isSafeInteger(len) || len <= space - offset || offset + len > payload.length) break;
		const record = payload
			.subarray(space + 1, offset + len)
			.toString("utf8")
			.replace(/\n$/u, "");
		if (record.startsWith("path=")) return record.slice(5);
		offset += len;
	}
	return null;
}

function headerRawPath(header: Buffer, paxPath: string | null, gnuPath: string | null): string {
	if (paxPath) return paxPath;
	if (gnuPath) return gnuPath;
	const name = tarString(header, 0, 100);
	const prefix = tarString(header, 345, 500);
	return prefix ? `${prefix}/${name}` : name;
}

const isRegularType = (typeFlag: number): boolean => typeFlag === 0 || typeFlag === 48;
const isDirectoryType = (typeFlag: number): boolean => typeFlag === 53;
const isMetadataType = (typeFlag: number): boolean => typeFlag === 120 || typeFlag === 103 || typeFlag === 76;

async function finishTarBody(
	state: TarParserState,
	onEntry: (entry: TarEntry, body: Buffer | null) => Promise<void> | void,
): Promise<void> {
	if (state.metaType !== null) {
		const payload = Buffer.concat(state.chunks);
		if (state.metaType === 120) state.paxPath = parsePaxPath(payload);
		else if (state.metaType === 76) state.gnuPath = payload.toString("utf8").replace(/\0.*$/u, "");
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

async function consumeTarHeader(
	state: TarParserState,
	header: Buffer,
	shouldReadBody: (entry: TarEntry) => boolean,
	onEntry: (entry: TarEntry, body: Buffer | null) => Promise<void> | void,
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
		if (size === 0) await finishTarBody(state, onEntry);
		return true;
	}
	const rawPath = headerRawPath(header, state.paxPath, state.gnuPath);
	state.paxPath = null;
	state.gnuPath = null;
	if (
		rawPath.startsWith("/") ||
		rawPath.includes("\\") ||
		rawPath.includes(":") ||
		rawPath.includes("\0") ||
		rawPath.includes("..")
	) {
		throw new Error(`Unsafe archive path: ${rawPath}`);
	}
	const relativePath = archiveRelativePath(rawPath);
	if (!relativePath) {
		state.entry = null;
		state.collectBody = false;
		return true;
	}
	const entry: TarEntry = { relativePath, typeFlag, size };
	state.entry = entry;
	state.collectBody = isRegularType(typeFlag) && shouldReadBody(entry);
	if (size === 0) await finishTarBody(state, onEntry);
	return true;
}

async function drainTarBuffer(
	state: TarParserState,
	shouldReadBody: (entry: TarEntry) => boolean,
	onEntry: (entry: TarEntry, body: Buffer | null) => Promise<void> | void,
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
				await finishTarBody(state, onEntry);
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
		if (!(await consumeTarHeader(state, header, shouldReadBody, onEntry))) break;
	}
}

async function streamTarEntries(
	archivePath: string,
	shouldReadBody: (entry: TarEntry) => boolean,
	onEntry: (entry: TarEntry, body: Buffer | null) => Promise<void> | void,
): Promise<void> {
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
	try {
		for await (const chunk of gunzip) {
			if (state.eof) continue;
			state.buffer = Buffer.concat([state.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
			await drainTarBuffer(state, shouldReadBody, onEntry);
		}
	} finally {
		source.destroy();
		gunzip.destroy();
	}
	if (state.remaining > 0 || state.metaType !== null || state.buffer.length > 0) {
		throw new Error("Malformed tar archive: unexpected end of stream");
	}
	await finishTarBody(state, onEntry);
}

const isSkillMarkdownPath = (rel: string, source: OfficialResearchSkillSource): boolean => {
	if (!rel.endsWith("/SKILL.md")) return false;
	const prefixes = source.allowedPathPrefixes ?? ["skills/"];
	return prefixes.some((prefix) => rel.startsWith(prefix));
};

function fallbackSkillName(relativePath: string): string {
	const parts = relativePath.split("/");
	return parts.at(-2) ?? "unknown";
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
