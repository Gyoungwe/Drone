import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { normalizeSafeTarPath, walkStrictTarGzEntries } from "../tar-ustar";
import { NSH_HOT_MANIFEST_FILENAME, NSH_HOT_MANIFEST_SIG_FILENAME } from "./nsh-updater-crypto";

const MAX_TAR_ENTRIES = 10_000;
const MAX_TAR_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_TAR_UNCOMPRESSED_BYTES = MAX_TAR_TOTAL_BYTES + 16 * 1024 * 1024;
const FORBIDDEN_EXTENSIONS = [
	".node",
	".dylib",
	".so",
	".dll",
	".exe",
	".framework",
	".app",
	".ps1",
	".bat",
	".cmd",
	".com",
	".msi",
	".pkg",
	".dmg",
];

export interface SafeTarExtractResult {
	readonly files: readonly string[];
	readonly totalBytes: number;
}

interface ExtractState {
	readonly root: string;
	readonly files: string[];
	readonly seenLower: Set<string>;
	totalBytes: number;
	entryCount: number;
}

function hasForbiddenExtension(relPath: string): boolean {
	return relPath.split("/").some((seg) => {
		const lower = seg.toLowerCase();
		return FORBIDDEN_EXTENSIONS.some((ext) => lower.endsWith(ext));
	});
}

function normalizeSafeRelativePath(rawPath: string): string | null {
	const normalized = normalizeSafeTarPath(rawPath);
	if (!normalized || hasForbiddenExtension(normalized)) return null;
	return normalized;
}

function assertInsideRoot(root: string, relPath: string): string {
	const target = resolve(root, ...relPath.split("/"));
	if (target !== root && !target.startsWith(`${root}${sep}`)) {
		throw new Error(`Tar entry escapes destination root: ${relPath}`);
	}
	return target;
}

function writeSafeTarEntry(state: ExtractState, typeflag: string, rawPath: string, data: Uint8Array): void {
	if (typeflag === "5" && (rawPath === "." || rawPath === "./" || rawPath === "")) return;
	const safeRel = normalizeSafeRelativePath(rawPath);
	if (!safeRel) throw new Error(`Unsafe or forbidden tar entry path: ${rawPath}`);
	if (safeRel === NSH_HOT_MANIFEST_FILENAME || safeRel === NSH_HOT_MANIFEST_SIG_FILENAME) {
		throw new Error(`Tarball must not contain reserved metadata file: ${safeRel}`);
	}
	state.entryCount += 1;
	if (state.entryCount > MAX_TAR_ENTRIES) throw new Error("Tar archive exceeds maximum entry count");
	const target = assertInsideRoot(state.root, safeRel);
	if (typeflag === "5") {
		mkdirSync(target, { recursive: true, mode: 0o700 });
		return;
	}
	const lower = safeRel.toLowerCase();
	if (state.seenLower.has(lower)) throw new Error(`Duplicate tar entry: ${safeRel}`);
	state.seenLower.add(lower);
	state.totalBytes += data.byteLength;
	if (state.totalBytes > MAX_TAR_TOTAL_BYTES) throw new Error("Tar archive exceeds maximum extracted size");
	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	writeFileSync(target, data, { mode: 0o600, flag: "wx" });
	state.files.push(safeRel);
}

/**
 * Safely extracts a `.tar.gz` archive into `destDir` using only Node built-ins.
 * Rejects symlinks, hardlinks, path traversal, forbidden binaries, and archive bombs.
 */
export function extractHotTarGzSafe(tarGzBytes: Uint8Array, destDir: string): SafeTarExtractResult {
	const root = resolve(destDir);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const state: ExtractState = { root, files: [], seenLower: new Set(), totalBytes: 0, entryCount: 0 };

	walkStrictTarGzEntries(tarGzBytes, { maxUncompressedBytes: MAX_TAR_UNCOMPRESSED_BYTES }, (entry) => {
		writeSafeTarEntry(state, entry.typeflag, entry.rawPath, entry.data);
	});
	return { files: state.files, totalBytes: state.totalBytes };
}
