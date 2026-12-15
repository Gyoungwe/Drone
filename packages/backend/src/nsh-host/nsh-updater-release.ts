import { REDIRECT_STATUSES } from "../https-download";
import {
	type AllowlistedFetchOptions,
	assertAllowedUpdateUrl,
	compareSemver,
	fetchAllowlistedText,
	type NshUpdateInfo,
	parseSha256Sums,
	type UpdateFetch,
} from "./nsh-updater";
import { NshHostError } from "./types";

export const DEFAULT_LATEST_WEB_RELEASE_URL = "https://github.com/Gyoungwe/Drone/releases/latest";
export const DEFAULT_LATEST_DOWNLOAD_BASE_URL = "https://github.com/Gyoungwe/Drone/releases/latest/download";
export const DEFAULT_RELEASE_DOWNLOAD_BASE_URL = "https://github.com/Gyoungwe/Drone/releases/download";
export const DEFAULT_ROLLING_DOWNLOAD_BASE_URL =
	"https://github.com/Gyoungwe/Drone/releases/download/hot-latest";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;
const DRONE_RELEASE_TAG_PATH_RE = /^\/Gyoungwe\/Drone\/releases\/tag\/(v?[^/?#]+)$/;
const UPDATE_HTTP_STATUS_RE = /\bHTTP (\d+)$/;

export function extractUpdateHttpStatus(error: unknown): number | null {
	if (!(error instanceof NshHostError) || error.code !== "UPDATE_HTTP_ERROR") return null;
	const match = UPDATE_HTTP_STATUS_RE.exec(error.message);
	return match?.[1] ? Number(match[1]) : null;
}

export async function resolveLatestReleaseTagViaWebRedirect(options?: {
	readonly fetchImpl?: UpdateFetch;
	readonly timeoutMs?: number;
}): Promise<{ readonly latestVersion: string; readonly releaseHtmlUrl: string }> {
	const fetchFn = options?.fetchImpl ?? fetch;
	const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	let currentUrl = assertAllowedUpdateUrl(DEFAULT_LATEST_WEB_RELEASE_URL);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
			controller.signal.throwIfAborted();
			const response = await fetchFn(currentUrl.href, {
				method: "GET",
				redirect: "manual",
				signal: controller.signal,
				headers: { "User-Agent": "Drone-NSH-Updater/1.0", Accept: "text/html,*/*" },
			});
			await response.body?.cancel().catch(() => undefined);
			if (!REDIRECT_STATUSES.has(response.status)) {
				if (!response.ok) {
					throw new NshHostError("UPDATE_HTTP_ERROR", `Update request failed with HTTP ${response.status}`);
				}
				throw new NshHostError(
					"UPDATE_INVALID_PAYLOAD",
					"Latest release web endpoint did not redirect to a release tag",
				);
			}
			if (hop === MAX_REDIRECTS) {
				throw new NshHostError("UPDATE_REDIRECT_LIMIT", `Exceeded maximum ${MAX_REDIRECTS} redirects`);
			}
			const location = response.headers.get("location")?.trim();
			if (!location) {
				throw new NshHostError("UPDATE_REDIRECT_INVALID", "Redirect response missing Location header");
			}
			let nextHref: string;
			try {
				nextHref = new URL(location, currentUrl).href;
			} catch {
				throw new NshHostError("UPDATE_REDIRECT_INVALID", `Invalid redirect Location header: ${location}`);
			}
			const nextUrl = assertAllowedUpdateUrl(nextHref);
			if (nextUrl.hostname.toLowerCase() === "github.com") {
				const tagMatch = DRONE_RELEASE_TAG_PATH_RE.exec(nextUrl.pathname);
				if (tagMatch?.[1]) {
					const rawTag = tagMatch[1].trim();
					const latestVersion = rawTag.replace(/^v/, "");
					compareSemver(latestVersion, "0.0.0");
					const canonicalReleaseUrl = assertAllowedUpdateUrl(
						`https://github.com/Gyoungwe/Drone/releases/tag/${rawTag}`,
					).href;
					return { latestVersion, releaseHtmlUrl: canonicalReleaseUrl };
				}
			}
			currentUrl = nextUrl;
		}
		throw new NshHostError("UPDATE_REDIRECT_LIMIT", `Exceeded maximum ${MAX_REDIRECTS} redirects`);
	} finally {
		clearTimeout(timer);
	}
}

async function fetchExpectedAssetSha256(
	sumsUrl: string,
	targetAssetName: string,
	latestVersion: string,
	fetchOpts: AllowlistedFetchOptions,
): Promise<string> {
	const sumsText = await fetchAllowlistedText(sumsUrl, fetchOpts);
	const expectedSha256 = parseSha256Sums(sumsText).get(targetAssetName);
	if (!expectedSha256) {
		throw new NshHostError(
			"SHA256_MISSING",
			`SHA256SUMS for v${latestVersion} does not contain ${targetAssetName}`,
		);
	}
	return expectedSha256;
}

function buildNoAssetUpdateInfo(
	currentVersion: string,
	latestVersion: string,
	updateAvailable: boolean,
	releaseUrl: string,
	assetName: string | null,
): NshUpdateInfo {
	return {
		currentVersion,
		latestVersion,
		updateAvailable,
		releaseUrl,
		assetName,
		assetDownloadUrl: null,
		expectedSha256: null,
	};
}

export async function checkForNshUpdateViaWeb(
	cleanCurrent: string,
	targetAssetName: string | null,
	fetchOpts: AllowlistedFetchOptions,
): Promise<NshUpdateInfo> {
	const { latestVersion, releaseHtmlUrl } = await resolveLatestReleaseTagViaWebRedirect(fetchOpts);
	const updateAvailable = compareSemver(latestVersion, cleanCurrent) > 0;
	if (!updateAvailable || !targetAssetName) {
		return buildNoAssetUpdateInfo(
			cleanCurrent,
			latestVersion,
			updateAvailable,
			releaseHtmlUrl,
			targetAssetName,
		);
	}
	const assetDownloadUrl = assertAllowedUpdateUrl(
		`${DEFAULT_RELEASE_DOWNLOAD_BASE_URL}/v${latestVersion}/${targetAssetName}`,
	).href;
	const sumsUrl = assertAllowedUpdateUrl(
		`${DEFAULT_RELEASE_DOWNLOAD_BASE_URL}/v${latestVersion}/SHA256SUMS`,
	).href;
	const expectedSha256 = await fetchExpectedAssetSha256(sumsUrl, targetAssetName, latestVersion, fetchOpts);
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

export async function checkForNshUpdateViaApi(
	releaseApiUrl: string,
	cleanCurrent: string,
	targetAssetName: string | null,
	fetchOpts: AllowlistedFetchOptions,
	fallbackOnRateLimit: boolean,
): Promise<NshUpdateInfo> {
	let release: {
		tag_name?: unknown;
		html_url?: unknown;
		assets?: ReadonlyArray<{ name?: unknown; browser_download_url?: unknown }>;
	};
	try {
		release = JSON.parse(await fetchAllowlistedText(releaseApiUrl, fetchOpts)) as typeof release;
	} catch (error) {
		const status = extractUpdateHttpStatus(error);
		if (fallbackOnRateLimit && (status === 403 || status === 429)) {
			return checkForNshUpdateViaWeb(cleanCurrent, targetAssetName, fetchOpts);
		}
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
	if (!updateAvailable || !targetAssetName) {
		return buildNoAssetUpdateInfo(
			cleanCurrent,
			latestVersion,
			updateAvailable,
			releaseHtmlUrl,
			targetAssetName,
		);
	}
	const assets = Array.isArray(release.assets) ? release.assets : [];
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
	const expectedSha256 = await fetchExpectedAssetSha256(sumsUrl, targetAssetName, latestVersion, fetchOpts);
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
