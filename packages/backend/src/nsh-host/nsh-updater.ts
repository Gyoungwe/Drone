import { createHash, timingSafeEqual } from "node:crypto";
import { constants as fsConstants, lstatSync } from "node:fs";
import { open } from "node:fs/promises";
import { NshHostError } from "./types";

export const DEFAULT_LATEST_RELEASE_URL = "https://api.github.com/repos/Gyoungwe/Drone/releases/latest";
export const ALLOWED_UPDATE_HOSTS: ReadonlySet<string> = new Set([
	"api.github.com",
	"github.com",
	"objects.githubusercontent.com",
	"release-assets.githubusercontent.com",
]);

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const SEMVER_RE =
	/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const NUMERIC_ID_RE = /^(?:0|[1-9]\d*)$/;

export type UpdateFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface NshUpdateCheckOptions {
	readonly currentVersion: string;
	readonly platform?: NodeJS.Platform;
	readonly arch?: string;
	readonly releaseUrl?: string;
	readonly timeoutMs?: number;
	readonly maxBytes?: number;
	readonly fetchImpl?: UpdateFetch;
}

export interface NshUpdateInfo {
	readonly currentVersion: string;
	readonly latestVersion: string;
	readonly updateAvailable: boolean;
	readonly releaseUrl: string;
	readonly assetName: string | null;
	readonly assetDownloadUrl: string | null;
	readonly expectedSha256: string | null;
}

export interface Sha256VerificationResult {
	readonly verified: true;
	readonly assetName: string;
	readonly sha256: string;
}

interface ParsedSemver {
	readonly major: bigint;
	readonly minor: bigint;
	readonly patch: bigint;
	readonly prerelease: readonly string[];
}

export function assertAllowedUpdateUrl(rawUrl: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new NshHostError("UPDATE_URL_INVALID", `Invalid update URL: ${rawUrl}`);
	}
	if (parsed.protocol !== "https:") {
		throw new NshHostError("UPDATE_URL_BLOCKED", `Update URL must use HTTPS: ${parsed.protocol}`);
	}
	if (parsed.username || parsed.password) {
		throw new NshHostError("UPDATE_URL_BLOCKED", "Update URL must not contain credentials");
	}
	if (parsed.port && parsed.port !== "443") {
		throw new NshHostError("UPDATE_URL_BLOCKED", `Update URL port is not allowed: ${parsed.port}`);
	}
	const host = parsed.hostname.toLowerCase();
	if (!ALLOWED_UPDATE_HOSTS.has(host)) {
		throw new NshHostError("UPDATE_URL_BLOCKED", `Update host is not allowlisted: ${host}`);
	}
	return parsed;
}

function parseSemver(version: string): ParsedSemver {
	const match = SEMVER_RE.exec(String(version ?? "").trim());
	if (!match) {
		throw new NshHostError("INVALID_VERSION", `Invalid semver string: "${version}"`);
	}
	return {
		major: BigInt(match[1] ?? "0"),
		minor: BigInt(match[2] ?? "0"),
		patch: BigInt(match[3] ?? "0"),
		prerelease: match[4] ? match[4].split(".") : [],
	};
}

export function compareSemver(left: string, right: string): -1 | 0 | 1 {
	const a = parseSemver(left);
	const b = parseSemver(right);
	for (const [x, y] of [
		[a.major, b.major],
		[a.minor, b.minor],
		[a.patch, b.patch],
	] as const) {
		if (x !== y) return x > y ? 1 : -1;
	}
	if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
	if (a.prerelease.length === 0) return 1;
	if (b.prerelease.length === 0) return -1;

	const len = Math.max(a.prerelease.length, b.prerelease.length);
	for (let i = 0; i < len; i += 1) {
		const idA = a.prerelease[i];
		const idB = b.prerelease[i];
		if (idA === undefined) return -1;
		if (idB === undefined) return 1;
		if (idA === idB) continue;
		const numA = NUMERIC_ID_RE.test(idA);
		const numB = NUMERIC_ID_RE.test(idB);
		if (numA && numB) return BigInt(idA) > BigInt(idB) ? 1 : -1;
		if (numA !== numB) return numA ? -1 : 1;
		return idA > idB ? 1 : -1;
	}
	return 0;
}

export function parseSha256Sums(sha256SumsText: string): ReadonlyMap<string, string> {
	const entries = new Map<string, string>();
	for (const rawLine of String(sha256SumsText ?? "").split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
		const hashHex = match?.[1];
		const rawName = match?.[2];
		if (!hashHex || !rawName) {
			throw new NshHostError("INVALID_SHA256SUMS", `Malformed SHA256SUMS line: "${line}"`);
		}
		const name = rawName.trim();
		if (name.includes("/") || name.includes("\\") || name.includes("\0") || name === "." || name === "..") {
			throw new NshHostError("INVALID_SHA256SUMS", `Unsafe asset name in SHA256SUMS: "${name}"`);
		}
		if (entries.has(name)) {
			throw new NshHostError("INVALID_SHA256SUMS", `Duplicate SHA256SUMS entry for "${name}"`);
		}
		entries.set(name, hashHex.toLowerCase());
	}
	return entries;
}

export async function verifyArtifactSha256(
	filePath: string,
	assetName: string,
	sha256SumsText: string,
): Promise<Sha256VerificationResult> {
	const sums = parseSha256Sums(sha256SumsText);
	const expected = sums.get(assetName);
	if (!expected || !SHA256_RE.test(expected)) {
		throw new NshHostError("SHA256_MISSING", `No SHA-256 entry found for "${assetName}" in SHA256SUMS`);
	}

	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(filePath);
	} catch {
		throw new NshHostError("ARTIFACT_MISSING", `Artifact file not found: ${filePath}`);
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new NshHostError("ARTIFACT_INVALID", "Artifact must be a non-symlink regular file");
	}

	const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
	const handle = await open(filePath, openFlags).catch((err: NodeJS.ErrnoException) => {
		if (err.code === "ELOOP") {
			throw new NshHostError("ARTIFACT_INVALID", "Artifact must be a non-symlink regular file");
		}
		throw new NshHostError("ARTIFACT_MISSING", `Artifact file cannot be opened: ${filePath}`);
	});
	const hash = createHash("sha256");
	try {
		const fdStat = await handle.stat();
		if (!fdStat.isFile()) {
			throw new NshHostError("ARTIFACT_INVALID", "Artifact must be a non-symlink regular file");
		}
		for await (const chunk of handle.createReadStream({ autoClose: false })) {
			hash.update(chunk as Buffer);
		}
	} finally {
		await handle.close();
	}
	const actual = hash.digest("hex");
	const actualBuf = Buffer.from(actual, "utf8");
	const expectedBuf = Buffer.from(expected, "utf8");
	if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
		throw new NshHostError(
			"SHA256_MISMATCH",
			`SHA-256 mismatch for "${assetName}": expected ${expected}, got ${actual}`,
		);
	}
	return { verified: true, assetName, sha256: actual };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
	const contentLength = response.headers.get("content-length");
	if (contentLength && Number(contentLength) > maxBytes) {
		await response.body?.cancel();
		throw new NshHostError("UPDATE_RESPONSE_TOO_LARGE", `Response exceeds ${maxBytes} byte limit`);
	}
	if (!response.body) {
		const text = await response.text();
		if (Buffer.byteLength(text, "utf8") > maxBytes) {
			throw new NshHostError("UPDATE_RESPONSE_TOO_LARGE", `Response exceeds ${maxBytes} byte limit`);
		}
		return text;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw new NshHostError("UPDATE_RESPONSE_TOO_LARGE", `Response exceeds ${maxBytes} byte limit`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks).toString("utf8");
}

export async function fetchAllowlistedText(
	rawUrl: string,
	options: { readonly fetchImpl?: UpdateFetch; readonly timeoutMs?: number; readonly maxBytes?: number } = {},
): Promise<string> {
	const fetchFn = options.fetchImpl ?? fetch;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	let currentUrl = assertAllowedUpdateUrl(rawUrl).href;

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
			const parsedCurrent = new URL(currentUrl);
			const response = await fetchFn(currentUrl, {
				method: "GET",
				redirect: "manual",
				signal: controller.signal,
				headers: {
					Accept: parsedCurrent.hostname === "api.github.com" ? "application/vnd.github+json" : "*/*",
					"User-Agent": "Drone-NSH-Updater/1.0",
				},
			});
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel();
				const location = response.headers.get("location");
				if (!location) {
					throw new NshHostError("UPDATE_REDIRECT_INVALID", "Redirect response missing Location header");
				}
				let nextUrl: string;
				try {
					nextUrl = new URL(location, currentUrl).href;
				} catch {
					throw new NshHostError("UPDATE_REDIRECT_INVALID", `Invalid redirect Location header: ${location}`);
				}
				currentUrl = assertAllowedUpdateUrl(nextUrl).href;
				continue;
			}
			if (!response.ok) {
				await response.body?.cancel();
				throw new NshHostError("UPDATE_HTTP_ERROR", `Update request failed with HTTP ${response.status}`);
			}
			return await readBoundedText(response, maxBytes);
		}
		throw new NshHostError("UPDATE_REDIRECT_LIMIT", `Exceeded maximum ${MAX_REDIRECTS} redirects`);
	} finally {
		clearTimeout(timer);
	}
}

export function expectedAssetNameForTarget(platform: NodeJS.Platform, arch: string): string | null {
	if (platform === "darwin" && arch === "arm64") return "drone-mac-arm64.dmg";
	if (platform === "darwin" && arch === "x64") return "drone-mac-x64.dmg";
	if (platform === "win32" && arch === "x64") return "drone-windows-x64.zip";
	return null;
}

async function resolveVerifiedReleaseAsset(
	assets: ReadonlyArray<{ name?: unknown; browser_download_url?: unknown }>,
	latestVersion: string,
	targetAssetName: string,
	fetchOptions: { readonly fetchImpl?: UpdateFetch; readonly timeoutMs?: number; readonly maxBytes?: number },
): Promise<{ readonly assetDownloadUrl: string; readonly expectedSha256: string }> {
	const targetAsset = assets.find((a) => a?.name === targetAssetName);
	const sumsAsset = assets.find((a) => a?.name === "SHA256SUMS");
	if (
		!targetAsset ||
		typeof targetAsset.browser_download_url !== "string" ||
		!sumsAsset ||
		typeof sumsAsset.browser_download_url !== "string"
	) {
		throw new NshHostError(
			"SHA256_MISSING",
			`Release v${latestVersion} is missing ${targetAssetName} or SHA256SUMS`,
		);
	}
	const assetDownloadUrl = assertAllowedUpdateUrl(targetAsset.browser_download_url).href;
	const sumsUrl = assertAllowedUpdateUrl(sumsAsset.browser_download_url).href;
	const sumsText = await fetchAllowlistedText(sumsUrl, fetchOptions);
	const expectedSha256 = parseSha256Sums(sumsText).get(targetAssetName);
	if (!expectedSha256) {
		throw new NshHostError(
			"SHA256_MISSING",
			`SHA256SUMS for v${latestVersion} does not contain ${targetAssetName}`,
		);
	}
	return { assetDownloadUrl, expectedSha256 };
}

export async function checkForNshUpdate(options: NshUpdateCheckOptions): Promise<NshUpdateInfo> {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const releaseApiUrl = options.releaseUrl ?? DEFAULT_LATEST_RELEASE_URL;
	const cleanCurrent = options.currentVersion.trim().replace(/^v/, "");
	parseSemver(cleanCurrent);
	const fetchOpts = {
		fetchImpl: options.fetchImpl,
		timeoutMs: options.timeoutMs,
		maxBytes: options.maxBytes,
	};

	let release: {
		tag_name?: unknown;
		html_url?: unknown;
		assets?: ReadonlyArray<{ name?: unknown; browser_download_url?: unknown }>;
	};
	try {
		release = JSON.parse(await fetchAllowlistedText(releaseApiUrl, fetchOpts)) as typeof release;
	} catch (error) {
		if (error instanceof NshHostError) throw error;
		throw new NshHostError("UPDATE_INVALID_PAYLOAD", "Latest release response is not valid JSON");
	}
	if (typeof release?.tag_name !== "string" || !release.tag_name.trim()) {
		throw new NshHostError("UPDATE_INVALID_PAYLOAD", "Latest release payload missing tag_name");
	}
	const latestVersion = release.tag_name.trim().replace(/^v/, "");
	const updateAvailable = compareSemver(latestVersion, cleanCurrent) > 0;
	const releaseHtmlUrl =
		typeof release.html_url === "string" && release.html_url.trim()
			? assertAllowedUpdateUrl(release.html_url).href
			: "https://github.com/Gyoungwe/Drone/releases";
	const targetAssetName = expectedAssetNameForTarget(platform, arch);
	if (!updateAvailable || !targetAssetName) {
		return {
			currentVersion: cleanCurrent,
			latestVersion,
			updateAvailable,
			releaseUrl: releaseHtmlUrl,
			assetName: targetAssetName,
			assetDownloadUrl: null,
			expectedSha256: null,
		};
	}
	const { assetDownloadUrl, expectedSha256 } = await resolveVerifiedReleaseAsset(
		Array.isArray(release.assets) ? release.assets : [],
		latestVersion,
		targetAssetName,
		fetchOpts,
	);
	return {
		currentVersion: cleanCurrent,
		latestVersion,
		updateAvailable: true,
		releaseUrl: releaseHtmlUrl,
		assetName: targetAssetName,
		assetDownloadUrl,
		expectedSha256,
	};
}
