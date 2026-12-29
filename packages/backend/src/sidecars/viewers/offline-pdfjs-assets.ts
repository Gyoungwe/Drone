import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import { isWithinDirectory } from "../../nsh-host/handlers/settings-guards";
import { NshHostError } from "../../nsh-host/types";

export const OFFLINE_PDFJS_ROUTE_PREFIX = "/_assets/pdfjs/";
export const OFFLINE_PDFJS_SCRIPT_URL = "/_assets/pdfjs/pdf.min.mjs";
export const OFFLINE_PDFJS_WORKER_URL = "/_assets/pdfjs/pdf.worker.min.mjs";

const MAX_PDFJS_ASSET_BYTES = 8 * 1024 * 1024;
const ALLOWED_PDFJS_ASSETS: Readonly<Record<string, string>> = {
	"pdf.min.mjs": "pdf.min.mjs",
	"pdf.worker.min.mjs": "pdf.worker.min.mjs",
	"pdf.sandbox.min.mjs": "pdf.sandbox.min.mjs",
	"pdf.mjs": "pdf.mjs",
	"pdf.worker.mjs": "pdf.worker.mjs",
};

export interface OfflinePdfjsAsset {
	readonly filename: string;
	readonly mimeType: string;
	readonly content: Buffer;
	readonly version: string;
}

const assetCache = new Map<string, OfflinePdfjsAsset>();
const pkgMetaCache = new Map<string, { readonly buildDir: string; readonly version: string }>();

function assertSafeAssetName(rawName: string): string {
	const bad =
		!rawName ||
		rawName !== rawName.trim() ||
		rawName.length > 64 ||
		/(?:\.\.|\/|\\|%|\0)/u.test(rawName) ||
		hasControlChar(rawName, { includeLineSeparators: true });
	if (bad) throw new NshHostError("FORBIDDEN", "Invalid offline PDF.js asset name");
	if (!Object.hasOwn(ALLOWED_PDFJS_ASSETS, rawName)) {
		throw new NshHostError("NOT_FOUND", `Unsupported offline PDF.js asset: ${rawName}`);
	}
	return ALLOWED_PDFJS_ASSETS[rawName] ?? rawName;
}

const PDFJS_SEMVER_RE = /^(\d+)\.(\d+)(?:\.(\d+))?/u;

/** Strictly enforces `pdfjs-dist >= 4.10` to reject vulnerable 3.x and early 4.0–4.9 builds. */
export function isSupportedPdfjsVersion(version: string): boolean {
	const match = PDFJS_SEMVER_RE.exec(version.trim());
	if (!match) return false;
	const major = Number.parseInt(match[1] ?? "0", 10);
	const minor = Number.parseInt(match[2] ?? "0", 10);
	return major > 4 || (major === 4 && minor >= 10);
}

async function resolvePdfjsPackageInfo(overrideBuildDir?: string) {
	if (overrideBuildDir) {
		return { buildDir: await realpath(resolve(overrideBuildDir)), version: "override" };
	}
	const cached = pkgMetaCache.get("default");
	if (cached) return cached;
	const pkgJsonPath = createRequire(import.meta.url).resolve("pdfjs-dist/package.json");
	const raw = JSON.parse(await readFile(pkgJsonPath, "utf8")) as { version?: unknown };
	const version = typeof raw.version === "string" ? raw.version : "unknown";
	if (!isSupportedPdfjsVersion(version)) {
		throw new NshHostError(
			"SECURITY_ERROR",
			`Refusing unsafe pdfjs-dist version (requires >= 4.10): ${version}`,
		);
	}
	const meta = { buildDir: await realpath(join(dirname(pkgJsonPath), "build")), version };
	pkgMetaCache.set("default", meta);
	return meta;
}

async function readBoundedNoFollow(filePath: string, maxBytes: number): Promise<Buffer> {
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	const handle = await open(filePath, flags);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > maxBytes) {
			throw new NshHostError("FORBIDDEN", "Offline PDF.js asset is invalid or exceeds size budget");
		}
		const chunks: Buffer[] = [];
		const buf = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, maxBytes)));
		for (let total = 0; ; ) {
			const { bytesRead } = await handle.read(buf, 0, buf.length, null);
			if (bytesRead === 0) return Buffer.concat(chunks, total);
			total += bytesRead;
			if (total > maxBytes) throw new NshHostError("PAYLOAD_TOO_LARGE", "Offline PDF.js asset too large");
			chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
		}
	} finally {
		await handle.close();
	}
}

export async function resolveOfflinePdfjsAssetPath(assetName: string, overrideBuildDir?: string) {
	const filename = assertSafeAssetName(assetName);
	const { buildDir, version } = await resolvePdfjsPackageInfo(overrideBuildDir);
	const candidate = resolve(buildDir, filename);
	const info = await lstat(candidate).catch(() => null);
	if (!info?.isFile() || info.isSymbolicLink()) {
		throw new NshHostError("FORBIDDEN", `Offline PDF.js asset must be a regular file: ${filename}`);
	}
	const canonicalPath = await realpath(candidate);
	if (!isWithinDirectory(canonicalPath, buildDir)) {
		throw new NshHostError("FORBIDDEN", "Offline PDF.js asset escapes package directory");
	}
	return { canonicalPath, filename, version };
}

export async function readOfflinePdfjsAsset(
	assetName: string,
	overrideBuildDir?: string,
): Promise<OfflinePdfjsAsset> {
	const filename = assertSafeAssetName(assetName);
	const cached = overrideBuildDir ? undefined : assetCache.get(filename);
	if (cached) return cached;
	const resolved = await resolveOfflinePdfjsAssetPath(filename, overrideBuildDir);
	const content = await readBoundedNoFollow(resolved.canonicalPath, MAX_PDFJS_ASSET_BYTES);
	const asset: OfflinePdfjsAsset = {
		filename: resolved.filename,
		mimeType: "application/javascript; charset=utf-8",
		content,
		version: resolved.version,
	};
	if (!overrideBuildDir) assetCache.set(filename, asset);
	return asset;
}

export async function tryServeOfflinePdfjsRoute(
	pathname: string,
	overrideBuildDir?: string,
): Promise<OfflinePdfjsAsset | null> {
	if (!pathname.startsWith(OFFLINE_PDFJS_ROUTE_PREFIX)) return null;
	const rawSuffix = pathname.slice(OFFLINE_PDFJS_ROUTE_PREFIX.length);
	if (/(?:\.\.|\/|\\|%2e|%2f|%5c)/iu.test(rawSuffix)) {
		throw new NshHostError("FORBIDDEN", "Path traversal rejected on offline PDF.js route");
	}
	try {
		return await readOfflinePdfjsAsset(decodeURIComponent(rawSuffix), overrideBuildDir);
	} catch (err) {
		if (err instanceof NshHostError) throw err;
		throw new NshHostError("FORBIDDEN", "Malformed offline PDF.js asset path");
	}
}
