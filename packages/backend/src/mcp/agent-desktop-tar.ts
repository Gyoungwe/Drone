import { posix } from "node:path";
import { normalizeSafeTarPath, walkStrictTarGzEntries } from "../tar-ustar";

export const MAX_AGENT_DESKTOP_TAR_ENTRIES = 64;
export const MAX_AGENT_DESKTOP_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

/**
 * Pure-Node strict single-binary extractor for pinned `agent-desktop` `.tar.gz` archives.
 * Rejects symlinks, hardlinks, device nodes, path traversal, absolute/drive paths,
 * archive bombs (>32 MiB or >64 entries), zero matches, and duplicate binary matches.
 */
export function extractAgentDesktopBinaryFromTarGz(
	tarGzBytes: Uint8Array,
	expectedBinaryName: string,
): Buffer {
	if (!expectedBinaryName || expectedBinaryName.includes("/") || expectedBinaryName.includes("\\")) {
		throw new Error(`Invalid expected binary name: ${expectedBinaryName}`);
	}
	let entryCount = 0;
	let matched: Buffer | null = null;

	walkStrictTarGzEntries(
		tarGzBytes,
		{ maxUncompressedBytes: MAX_AGENT_DESKTOP_UNCOMPRESSED_BYTES },
		({ typeflag, rawPath, data }) => {
			if (typeflag === "5" && (rawPath === "." || rawPath === "./" || rawPath === "")) return;
			const safePath = normalizeSafeTarPath(rawPath);
			if (!safePath) throw new Error(`Unsafe tar entry path: ${rawPath}`);
			entryCount += 1;
			if (entryCount > MAX_AGENT_DESKTOP_TAR_ENTRIES) {
				throw new Error("Tar archive exceeds maximum entry count");
			}
			if (typeflag === "5") return;
			if (posix.basename(safePath) === expectedBinaryName) {
				if (matched !== null) {
					throw new Error(`Duplicate "${expectedBinaryName}" binary entries found in tar archive`);
				}
				if (data.byteLength === 0) throw new Error(`Extracted "${expectedBinaryName}" binary is empty`);
				matched = Buffer.from(data);
			}
		},
	);
	if (!matched) {
		throw new Error(`Expected binary "${expectedBinaryName}" not found in tar archive`);
	}
	return matched;
}
