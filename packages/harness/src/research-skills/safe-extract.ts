import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { isDirectoryType, isRegularType, streamTarEntries } from "./tar-extract.ts";

const DEFAULT_MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_EXTRACTED_BYTES = 30 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 2000;

export interface SafeTarLimits {
	maxUncompressedBytes?: number;
	maxExtractedBytes?: number;
	maxEntries?: number;
}

/**
 * Pure-Node safe `.tar.gz` extractor: rejects symlinks, hardlinks, path traversal,
 * duplicate paths, and decompression bombs before writing any file to disk.
 */
export async function extractSafeTarGz(
	archivePath: string,
	extractDir: string,
	limits?: SafeTarLimits,
): Promise<void> {
	const maxUncompressed = limits?.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
	const maxExtracted = limits?.maxExtractedBytes ?? DEFAULT_MAX_EXTRACTED_BYTES;
	const maxEntries = limits?.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const seen = new Set<string>();
	let entries = 0;
	let extractedBytes = 0;

	await streamTarEntries(
		archivePath,
		(entry) => {
			if (!entry.relativePath) return false;
			entries += 1;
			if (entries > maxEntries) throw new Error(`Archive exceeds ${maxEntries} entry limit`);
			if (entry.typeFlag === 0x31 || entry.typeFlag === 0x32) {
				throw new Error(`Archive contains disallowed symbolic links or hardlinks: ${entry.relativePath}`);
			}
			if (!isDirectoryType(entry.typeFlag) && !isRegularType(entry.typeFlag)) {
				throw new Error(`Archive contains unsupported non-regular entry: ${entry.relativePath}`);
			}
			if (extractedBytes + entry.size > maxExtracted) {
				throw new Error(`Archive exceeds ${maxExtracted}-byte extracted size limit`);
			}
			return isRegularType(entry.typeFlag);
		},
		async (entry, body) => {
			if (!entry.relativePath) return;
			if (entry.typeFlag === 0x31 || entry.typeFlag === 0x32) {
				throw new Error(`Archive contains disallowed symbolic links or hardlinks: ${entry.relativePath}`);
			}
			if (!isDirectoryType(entry.typeFlag) && !isRegularType(entry.typeFlag)) {
				throw new Error(`Archive contains unsupported non-regular entry: ${entry.relativePath}`);
			}
			const lowered = entry.relativePath.toLowerCase();
			if (seen.has(lowered)) throw new Error(`Archive contains duplicate path: ${entry.relativePath}`);
			seen.add(lowered);
			const target = join(extractDir, ...entry.relativePath.split("/"));
			if (isDirectoryType(entry.typeFlag)) {
				await fs.mkdir(target, { recursive: true });
				return;
			}
			const bytes = body ?? Buffer.alloc(0);
			extractedBytes += bytes.length;
			if (extractedBytes > maxExtracted) {
				throw new Error(`Archive exceeds ${maxExtracted}-byte extracted size limit`);
			}
			await fs.mkdir(dirname(target), { recursive: true });
			await fs.writeFile(target, bytes, { flag: "wx" });
		},
		maxUncompressed,
	);
}
