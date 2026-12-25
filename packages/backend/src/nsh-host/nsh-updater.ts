import { createHash, timingSafeEqual } from "node:crypto";
import { constants as fsConstants, lstatSync } from "node:fs";
import { open } from "node:fs/promises";
import { followRedirects, type HttpsDownloadFetcher, readBoundedBytes } from "../https-download";
import {
	checkForNshUpdateViaApi,
	checkForNshUpdateViaWeb,
	DEFAULT_LATEST_WEB_RELEASE_URL,
} from "./nsh-updater-release";
import { NshHostError } from "./types";

export const DEFAULT_LATEST_RELEASE_URL = "https://api.github.com/repos/Gyoungwe/Drone/releases/latest";
export const ALLOWED_UPDATE_HOSTS: ReadonlySet<string> = new Set([
	"api.github.com",
	"github.com",
	"objects.githubusercontent.com",
	"release-assets.githubusercontent.com",
]);

const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_STALL_TIMEOUT_MS = 45_000;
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

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

export interface AllowlistedFetchOptions {
	readonly fetchImpl?: UpdateFetch;
	readonly timeoutMs?: number;
	readonly stallTimeoutMs?: number;
	readonly maxBytes?: number;
	readonly signal?: AbortSignal;
	readonly onProgress?: (loadedBytes: number, totalBytes: number | null) => void;
	/** Explicit loopback base URL (`http://127.0.0.1:<port>` or `http://localhost:<port>`) for local E2E testing. */
	readonly allowLoopbackBaseUrl?: string;
	readonly env?: NodeJS.ProcessEnv;
}

function assertAllowedUrlOrLoopback(rawUrl: string, allowLoopbackBaseUrl?: string): URL {
	if (allowLoopbackBaseUrl) {
		try {
			const base = new URL(allowLoopbackBaseUrl);
			const target = new URL(rawUrl);
			const isLoopback =
				base.protocol === "http:" &&
				!base.username &&
				!base.password &&
				Boolean(base.port) &&
				LOOPBACK_HOSTS.has(base.hostname.toLowerCase());
			if (isLoopback && target.origin === base.origin && !target.username && !target.password) {
				return target;
			}
		} catch {
			// Fall through to strict production URL check.
		}
	}
	return assertAllowedUpdateUrl(rawUrl);
}

function buildAllowlistedHopHeaders(
	url: URL,
	hop: number,
	baseHeaders: Record<string, string>,
	env?: NodeJS.ProcessEnv,
): Record<string, string> {
	const isApiGithub =
		url.hostname.toLowerCase() === "api.github.com" &&
		url.protocol === "https:" &&
		(!url.port || url.port === "443");
	const tokenSource = env ?? process.env;
	const rawToken =
		isApiGithub && hop === 0 ? tokenSource.GITHUB_TOKEN?.trim() || tokenSource.GH_TOKEN?.trim() || "" : "";
	const token =
		rawToken && !rawToken.includes("\r") && !rawToken.includes("\n") && !rawToken.includes("\0")
			? rawToken
			: "";
	return {
		...baseHeaders,
		Accept: isApiGithub ? "application/vnd.github+json" : "*/*",
		...(token ? { Authorization: `Bearer ${token}` } : {}),
	};
}

export async function fetchAllowlistedBytes(
	rawUrl: string,
	options: AllowlistedFetchOptions = {},
): Promise<Buffer> {
	const fetchFn = (options.fetchImpl ?? fetch) as unknown as HttpsDownloadFetcher;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const start = assertAllowedUrlOrLoopback(rawUrl, options.allowLoopbackBaseUrl);

	if (options.signal?.aborted) {
		throw new NshHostError("UPDATE_ABORTED", "Update download aborted");
	}
	const controller = new AbortController();
	let timedOut = false;
	const onExternalAbort = () => controller.abort(options.signal?.reason);
	options.signal?.addEventListener("abort", onExternalAbort, { once: true });
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	timer.unref?.();
	try {
		const { response } = await followRedirects(start, {
			fetcher: fetchFn,
			method: "GET",
			signal: controller.signal,
			maxRedirects: MAX_REDIRECTS,
			headers: { "User-Agent": "Drone-NSH-Updater/1.0" },
			resolveHeaders: (url, hop, baseHeaders) =>
				buildAllowlistedHopHeaders(url, hop, baseHeaders, options.env),
			validateRedirect: (location, currentUrl) => {
				let nextUrl: string;
				try {
					nextUrl = new URL(location, currentUrl).href;
				} catch {
					throw new NshHostError("UPDATE_REDIRECT_INVALID", `Invalid redirect Location header: ${location}`);
				}
				return assertAllowedUrlOrLoopback(nextUrl, options.allowLoopbackBaseUrl);
			},
			missingLocationError: () =>
				new NshHostError("UPDATE_REDIRECT_INVALID", "Redirect response missing Location header"),
			tooManyRedirectsError: () =>
				new NshHostError("UPDATE_REDIRECT_LIMIT", `Exceeded maximum ${MAX_REDIRECTS} redirects`),
		});
		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			throw new NshHostError("UPDATE_HTTP_ERROR", `Update request failed with HTTP ${response.status ?? 0}`);
		}
		return await readBoundedBytes(
			response,
			maxBytes,
			() => new NshHostError("UPDATE_RESPONSE_TOO_LARGE", `Response exceeds ${maxBytes} byte limit`),
			{
				stallTimeoutMs,
				signal: controller.signal,
				onProgress: options.onProgress,
				onStallTimeout: () =>
					new NshHostError(
						"UPDATE_STALL_TIMEOUT",
						`Update download stalled after ${stallTimeoutMs}ms without data`,
					),
			},
		);
	} catch (error) {
		if (!controller.signal.aborted) controller.abort();
		if (error instanceof NshHostError) throw error;
		if (options.signal?.aborted) throw new NshHostError("UPDATE_ABORTED", "Update download aborted");
		if (timedOut) {
			throw new NshHostError("UPDATE_TIMEOUT", `Update download timed out and aborted after ${timeoutMs}ms`);
		}
		throw error;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onExternalAbort);
	}
}

export async function fetchAllowlistedText(
	rawUrl: string,
	options: AllowlistedFetchOptions = {},
): Promise<string> {
	return (await fetchAllowlistedBytes(rawUrl, options)).toString("utf8");
}

export function expectedAssetNameForTarget(platform: NodeJS.Platform, arch: string): string | null {
	if (platform === "darwin" && arch === "arm64") return "drone-mac-arm64.dmg";
	if (platform === "darwin" && arch === "x64") return "drone-mac-x64.dmg";
	if (platform === "win32" && arch === "x64") return "drone-windows-x64.zip";
	return null;
}

export async function checkForNshUpdate(options: NshUpdateCheckOptions): Promise<NshUpdateInfo> {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const cleanCurrent = options.currentVersion.trim().replace(/^v/, "");
	parseSemver(cleanCurrent);
	const fetchOpts = {
		fetchImpl: options.fetchImpl,
		timeoutMs: options.timeoutMs,
		maxBytes: options.maxBytes,
	};
	const targetAssetName = expectedAssetNameForTarget(platform, arch);
	if (!options.releaseUrl || options.releaseUrl === DEFAULT_LATEST_WEB_RELEASE_URL) {
		return checkForNshUpdateViaWeb(cleanCurrent, targetAssetName, fetchOpts);
	}
	return checkForNshUpdateViaApi(
		options.releaseUrl,
		cleanCurrent,
		targetAssetName,
		fetchOpts,
		options.releaseUrl === DEFAULT_LATEST_RELEASE_URL,
	);
}
