#!/usr/bin/env node
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { isMainModule } from "./is-main-module.mjs";

export const AGENT_DESKTOP_VERSION = "1.4.1";
export const AGENT_DESKTOP_RELEASE_BASE_URL = `https://github.com/vercel-labs/agent-desktop/releases/download/v${AGENT_DESKTOP_VERSION}`;
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 5;
const ALLOWED_DOWNLOAD_HOSTS = new Set([
	"github.com",
	"objects.githubusercontent.com",
	"release-assets.githubusercontent.com",
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_TAR_ENTRIES = 64;
const TAR_BLOCK_SIZE = 512;
const ALLOWED_TYPEFLAGS = new Set(["", "\0", "0", "5", "x", "g", "L"]);

const makeTarget = (platform, arch, archiveName, sizeBytes, sha256) => ({
	platform,
	arch,
	version: AGENT_DESKTOP_VERSION,
	archiveName,
	url: `${AGENT_DESKTOP_RELEASE_BASE_URL}/${archiveName}`,
	sizeBytes,
	sha256,
	binaryName: platform === "win32" ? "agent-desktop.exe" : "agent-desktop",
});

export const AGENT_DESKTOP_MANIFEST = Object.freeze({
	"darwin/arm64": makeTarget(
		"darwin",
		"arm64",
		"agent-desktop-v1.4.1-aarch64-apple-darwin.tar.gz",
		2_556_171,
		"2954c39e95c9091092f3a7422be3c996cb272022dcc4e1bbe4ebb2263f61c038",
	),
	"darwin/x64": makeTarget(
		"darwin",
		"x64",
		"agent-desktop-v1.4.1-x86_64-apple-darwin.tar.gz",
		2_703_959,
		"d8d0b4705f353ac666c4ce775c72d2d196c16d63514aa75a36b6a903b9f77710",
	),
	"win32/x64": makeTarget(
		"win32",
		"x64",
		"agent-desktop-v1.4.1-x86_64-pc-windows-msvc.tar.gz",
		2_068_172,
		"6eedf935ad62b73bd8fe2ce029d870694455f9a0b26bc5a548d4e0eebf8a0f7d",
	),
	"win32/arm64": makeTarget(
		"win32",
		"arm64",
		"agent-desktop-v1.4.1-aarch64-pc-windows-msvc.tar.gz",
		1_998_095,
		"7e8962f55c58cd52e21363bd3b45cf41073bdc53f80df59ce340a3d8c6e6c1b2",
	),
});

export function getAgentDesktopTarget(platform = process.platform, arch = process.arch) {
	const key = `${platform}/${arch}`;
	return Object.hasOwn(AGENT_DESKTOP_MANIFEST, key) ? AGENT_DESKTOP_MANIFEST[key] : null;
}

function sha256Equal(bytes, expectedHex) {
	const actual = createHash("sha256").update(bytes).digest("hex");
	const a = Buffer.from(actual, "utf8");
	const b = Buffer.from(expectedHex.trim().toLowerCase(), "utf8");
	return { ok: a.length === 64 && b.length === 64 && timingSafeEqual(a, b), actual };
}

function readCString(buf, start, len) {
	let end = start;
	const limit = Math.min(buf.length, start + len);
	while (end < limit && buf[end] !== 0) end += 1;
	return Buffer.from(buf.subarray(start, end)).toString("utf8");
}

function verifyHeaderChecksum(header) {
	const raw = readCString(header, 148, 8).trim();
	if (!/^[0-7]+$/.test(raw)) return false;
	let sum = 0;
	for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) sum += i >= 148 && i < 156 ? 32 : (header[i] ?? 0);
	return sum === Number.parseInt(raw, 8);
}

function parsePaxPath(data) {
	const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	let offset = 0;
	while (offset < buf.length) {
		const sp = buf.indexOf(0x20, offset);
		if (sp === -1) throw new Error("Malformed PAX header");
		const len = Number.parseInt(buf.subarray(offset, sp).toString("ascii"), 10);
		if (!Number.isSafeInteger(len) || len <= sp - offset + 1 || offset + len > buf.length) {
			throw new Error(`Invalid PAX record length: ${len}`);
		}
		const end = offset + len;
		const rec = buf.subarray(sp + 1, buf[end - 1] === 0x0a ? end - 1 : end).toString("utf8");
		if (rec.startsWith("path=")) return rec.slice(5);
		offset = end;
	}
	return null;
}

function normalizeEntryPath(rawPath) {
	if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) return null;
	if (/^[A-Za-z]:/.test(rawPath) || rawPath.startsWith("/")) return null;
	const stripped = rawPath.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
	if (!stripped || stripped === ".") return null;
	if (stripped.split("/").some((s) => s === "" || s === "." || s === "..")) return null;
	const norm = posix.normalize(stripped);
	return norm.startsWith("..") || norm.startsWith("/") ? null : norm;
}

export function extractSingleBinaryFromTarGz(tarGzBytes, expectedBinaryName) {
	const tar = gunzipSync(tarGzBytes, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
	let offset = 0;
	let count = 0;
	let paxPath = null;
	let gnuPath = null;
	let matched = null;
	while (offset + TAR_BLOCK_SIZE <= tar.length) {
		const header = tar.subarray(offset, offset + TAR_BLOCK_SIZE);
		if (header.every((b) => b === 0)) break;
		offset += TAR_BLOCK_SIZE;
		if (!verifyHeaderChecksum(header)) throw new Error("Invalid tar header checksum");
		const typeflag = String.fromCharCode(header[156] ?? 0);
		if (!ALLOWED_TYPEFLAGS.has(typeflag)) throw new Error(`Disallowed tar entry typeflag: ${typeflag}`);
		const sizeRaw = readCString(header, 124, 12).trim();
		const size = sizeRaw ? Number.parseInt(sizeRaw, 8) : 0;
		if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length)
			throw new Error("Invalid tar size");
		const data = tar.subarray(offset, offset + size);
		offset += Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
		if (typeflag === "x") {
			paxPath = parsePaxPath(data);
			continue;
		}
		if (typeflag === "g") continue;
		if (typeflag === "L") {
			gnuPath = Buffer.from(data).toString("utf8").replace(/\0+$/, "");
			continue;
		}
		const name = readCString(header, 0, 100);
		const prefix = readCString(header, 345, 155);
		const rawPath = paxPath ?? gnuPath ?? (prefix ? `${prefix}/${name}` : name);
		paxPath = null;
		gnuPath = null;
		if (typeflag === "5" && (rawPath === "." || rawPath === "./" || rawPath === "")) continue;
		const safePath = normalizeEntryPath(rawPath);
		if (!safePath) throw new Error(`Unsafe tar entry path: ${rawPath}`);
		count += 1;
		if (count > MAX_TAR_ENTRIES) throw new Error("Tar archive exceeds maximum entry count");
		if (typeflag !== "5" && posix.basename(safePath) === expectedBinaryName) {
			if (matched) throw new Error(`Duplicate "${expectedBinaryName}" binary in archive`);
			if (data.byteLength === 0) throw new Error(`Empty "${expectedBinaryName}" binary in archive`);
			matched = Buffer.from(data);
		}
	}
	if (!matched) throw new Error(`Expected binary "${expectedBinaryName}" not found in archive`);
	return matched;
}

export function assertAllowedDownloadUrl(rawUrl, allowLoopbackOrigin = "") {
	let parsed;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error(`Invalid download URL: ${rawUrl}`);
	}
	if (parsed.username || parsed.password) throw new Error("Download URL must not contain credentials");
	if (allowLoopbackOrigin) {
		const allowed = new URL(allowLoopbackOrigin);
		if (
			allowed.protocol === "http:" &&
			(allowed.hostname === "127.0.0.1" || allowed.hostname === "localhost") &&
			parsed.origin === allowed.origin
		) {
			return parsed;
		}
	}
	if (parsed.protocol !== "https:") throw new Error(`Download URL must use HTTPS: ${parsed.protocol}`);
	if (parsed.port && parsed.port !== "443") throw new Error(`Disallowed download port: ${parsed.port}`);
	if (!ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase())) {
		throw new Error(`Download host is not allowlisted: ${parsed.hostname}`);
	}
	return parsed;
}

async function readStreamBounded(res, maxBytes) {
	const contentLength = Number(res.headers?.get?.("content-length") ?? "");
	if (Number.isFinite(contentLength) && contentLength > maxBytes) {
		await res.body?.cancel?.().catch(() => undefined);
		throw new Error(`Downloaded archive exceeds ${maxBytes} byte limit`);
	}
	if (!res.body || typeof res.body.getReader !== "function") {
		const buf = Buffer.from(await res.arrayBuffer());
		if (buf.length > maxBytes) throw new Error(`Downloaded archive exceeds ${maxBytes} byte limit`);
		return buf;
	}
	const reader = res.body.getReader();
	const chunks = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new Error(`Downloaded archive exceeds ${maxBytes} byte limit`);
			}
			chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
		}
	} finally {
		reader.releaseLock?.();
	}
	return Buffer.concat(chunks, total);
}

async function downloadAllowlistedArchive(startUrl, options) {
	const fetchFn = options.fetchImpl ?? fetch;
	const loopback = options.allowLoopbackOrigin ?? "";
	const timeoutMs = options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	timer.unref?.();
	let current = assertAllowedDownloadUrl(startUrl, loopback);
	try {
		for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
			const res = await fetchFn(current.href, { redirect: "manual", signal: controller.signal });
			if (REDIRECT_STATUSES.has(res.status)) {
				await res.body?.cancel?.().catch(() => undefined);
				if (hop === MAX_REDIRECTS) throw new Error(`Exceeded maximum ${MAX_REDIRECTS} redirects`);
				const loc = res.headers?.get?.("location");
				if (!loc) throw new Error("Redirect response missing Location header");
				current = assertAllowedDownloadUrl(new URL(loc, current).href, loopback);
				continue;
			}
			if (!res.ok) {
				await res.body?.cancel?.().catch(() => undefined);
				throw new Error(`Download failed (${res.status}) for ${current.href}`);
			}
			return await readStreamBounded(res, options.maxArchiveBytes ?? MAX_ARCHIVE_BYTES);
		}
		throw new Error(`Exceeded maximum ${MAX_REDIRECTS} redirects`);
	} finally {
		clearTimeout(timer);
	}
}

export async function fetchAgentDesktopBinary(options) {
	const target = getAgentDesktopTarget(options.platform, options.arch);
	if (!target) throw new Error(`Unsupported platform/arch: ${options.platform}/${options.arch}`);
	if (!options.out) throw new Error("Missing required --out path");
	const expectedSha = (options.expectedSha256Override ?? target.sha256).toLowerCase();
	const url = options.urlOverride ?? target.url;
	const cachePath = options.cacheDir ? join(resolve(options.cacheDir), target.archiveName) : null;
	let archiveBytes = null;
	if (cachePath && existsSync(cachePath)) {
		const st = lstatSync(cachePath);
		if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_ARCHIVE_BYTES) {
			const cached = readFileSync(cachePath);
			if (sha256Equal(cached, expectedSha).ok) archiveBytes = cached;
			else rmSync(cachePath, { force: true });
		} else {
			rmSync(cachePath, { force: true });
		}
	}
	if (!archiveBytes) {
		archiveBytes = await downloadAllowlistedArchive(url, options);
		const check = sha256Equal(archiveBytes, expectedSha);
		if (!check.ok)
			throw new Error(
				`SHA-256 mismatch for ${target.archiveName}: expected ${expectedSha}, got ${check.actual}`,
			);
		if (cachePath) {
			mkdirSync(dirname(cachePath), { recursive: true });
			const tmpCache = `${cachePath}.tmp.${randomBytes(6).toString("hex")}`;
			writeFileSync(tmpCache, archiveBytes);
			renameSync(tmpCache, cachePath);
		}
	}
	const binaryBytes = extractSingleBinaryFromTarGz(archiveBytes, target.binaryName);
	const outPath = resolve(options.out);
	mkdirSync(dirname(outPath), { recursive: true });
	const tmpOut = `${outPath}.tmp.${randomBytes(6).toString("hex")}`;
	try {
		writeFileSync(tmpOut, binaryBytes, { flag: "wx", mode: 0o700 });
		if (target.platform !== "win32") chmodSync(tmpOut, 0o755);
		renameSync(tmpOut, outPath);
	} catch (err) {
		rmSync(tmpOut, { force: true });
		throw err;
	}
	return { outPath, version: target.version, sha256: expectedSha, bytes: binaryBytes.length };
}

function parseArgs(argv) {
	const opts = { platform: process.platform, arch: process.arch, cacheDir: "", out: "" };
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === "--platform") opts.platform = argv[++i] ?? "";
		else if (argv[i] === "--arch") opts.arch = argv[++i] ?? "";
		else if (argv[i] === "--cache-dir") opts.cacheDir = argv[++i] ?? "";
		else if (argv[i] === "--out") opts.out = argv[++i] ?? "";
	}
	return opts;
}

if (isMainModule(import.meta.url)) {
	fetchAgentDesktopBinary(parseArgs(process.argv.slice(2)))
		.then((res) => console.log(JSON.stringify(res, null, 2)))
		.catch((err) => {
			console.error(err instanceof Error ? err.message : String(err));
			process.exit(1);
		});
}
