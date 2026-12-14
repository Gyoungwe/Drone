import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const DEFAULT_SKIP_DIRS = new Set(["node_modules", "dist", "out", "coverage"]);

export function readJsonSync(filePath) {
	return JSON.parse(readFileSync(filePath, "utf8"));
}

export function sha256Hex(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

export async function sha256File(filePath) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(filePath)) hash.update(chunk);
	return hash.digest("hex");
}

export async function walkFiles(dir, options = {}) {
	const skipNames = options.skipNames ?? DEFAULT_SKIP_DIRS;
	const include = options.include;
	const files = [];
	async function visit(current) {
		const entries = await readdir(current, { withFileTypes: true });
		for (const entry of entries) {
			if (skipNames.has(entry.name)) continue;
			const fullPath = join(current, entry.name);
			if (entry.isDirectory()) {
				await visit(fullPath);
				continue;
			}
			if (!include || include(fullPath)) files.push(fullPath);
		}
	}
	await visit(dir);
	return files;
}

function tarField(header, start, end) {
	return header.toString("utf8", start, end).split("\0", 1)[0] ?? "";
}

/**
 * Iterate over raw entries in a gzipped USTAR/PAX tarball.
 * When `verifyChecksum` is true, validates each header checksum and entry bounds.
 */
export function* readTarGzEntries(bytes, { verifyChecksum = false, maxOutputLength } = {}) {
	const tar = maxOutputLength ? gunzipSync(bytes, { maxOutputLength }) : gunzipSync(bytes);
	let paxPath;
	for (let offset = 0; offset + 512 <= tar.length; ) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break;
		if (verifyChecksum) {
			const checksum = header.reduce(
				(sum, byte, index) => sum + (index < 148 || index >= 156 ? byte : 32),
				0,
			);
			assert.equal(checksum, Number.parseInt(tarField(header, 148, 156).trim(), 8), "invalid tar checksum");
		}
		const size = Number.parseInt(tarField(header, 124, 136).trim() || "0", 8);
		const start = offset + 512;
		if (verifyChecksum)
			assert(Number.isSafeInteger(size) && start + size <= tar.length, "truncated tar entry");
		const type = header.toString("latin1", 156, 157);
		const body = tar.subarray(start, start + size);
		offset = start + Math.ceil(size / 512) * 512;
		if (type === "x" && !verifyChecksum) {
			paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/u.exec(body.toString("utf8"))?.[1];
			continue;
		}
		const prefix = tarField(header, 345, 500);
		const rawPath = prefix ? `${prefix}/${tarField(header, 0, 100)}` : tarField(header, 0, 100);
		const entryPath = paxPath ?? rawPath;
		paxPath = undefined;
		yield { entryPath, type, body };
	}
}

/**
 * Regular files of an npm tarball keyed by their path inside the package (`package/` stripped).
 */
export function readNpmPackTarGzFiles(bytes) {
	const files = new Map();
	for (const { entryPath, type, body } of readTarGzEntries(bytes)) {
		if (type === "0" || type === "\0") {
			files.set(entryPath.replace(/^[^/]+\//u, ""), Buffer.from(body));
		}
	}
	return files;
}

/**
 * Inspect an `npm pack` `.tgz` buffer and return parsed `package/package.json`,
 * refusing symlinks, path traversal, and non-regular entry types.
 */
export function readNpmPackTarGzPackageJson(bytes) {
	let pkg;
	for (const { entryPath, type, body } of readTarGzEntries(bytes, {
		verifyChecksum: true,
		maxOutputLength: 256 * 1024 * 1024,
	})) {
		const parts = entryPath.replace(/\/$/u, "").split("/");
		assert(
			parts[0] === "package" &&
				!/[\\\0]/u.test(entryPath) &&
				!parts.some((part) => ["", ".", ".."].includes(part)),
			`unsafe path ${entryPath}`,
		);
		assert(
			["0", "\0", "5"].includes(type),
			`tar entry type ${JSON.stringify(type)} is not allowed: ${entryPath}`,
		);
		if (entryPath === "package/package.json") pkg = JSON.parse(body.toString("utf8"));
	}
	assert(pkg, "archive has no package/package.json");
	return pkg;
}
