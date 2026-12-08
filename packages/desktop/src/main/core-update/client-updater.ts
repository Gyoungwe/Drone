import { activateStagedSlotAsTrial, readActiveCoreState } from "./slots";
import { type CoreUpdateManifest, MANIFEST_FILENAME, MANIFEST_SIG_FILENAME, semverGte } from "./types";
import { stageVerifiedCoreTarball, type VerifyManifestOptions, verifySignedManifest } from "./verifier";

export const LATEST_RELEASE_API_URL = "https://api.github.com/repos/Gyoungwe/Drone/releases/latest";
const ALLOWED_DOWNLOAD_HOSTS = new Set([
	"api.github.com",
	"github.com",
	"objects.githubusercontent.com",
	"release-assets.githubusercontent.com",
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const METADATA_TIMEOUT_MS = 15_000;
const TARBALL_TIMEOUT_MS = 120_000;
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_SIG_BYTES = 4 * 1024;
export const MAX_TARBALL_BYTES = 64 * 1024 * 1024;

type ReleaseAsset = { readonly name: string; readonly browser_download_url: string };

export interface CoreUpdateClientDeps {
	readonly baseDir: string;
	readonly shellVersion: string;
	readonly coreVersion: string;
	readonly shellAbi: string;
	readonly fetchImpl: typeof fetch;
	readonly publicKeys?: Readonly<Record<string, string>>;
	readonly releaseApiUrl?: string;
	readonly nowMs?: () => number;
	readonly getAutoRestartEnabled?: () => boolean;
	readonly onProgress?: (percent: number, version: string) => void;
	readonly onLog?: (level: "info" | "warn" | "error", message: string, details?: unknown) => void;
}

export type CoreUpdateCheckOutcome =
	| { readonly outcome: "no-core-assets" }
	| { readonly outcome: "up-to-date" }
	| { readonly outcome: "shell-required"; readonly version: string; readonly reason: string }
	| {
			readonly outcome: "staged";
			readonly version: string;
			readonly slotId: string;
			readonly autoRestartPending: boolean;
	  }
	| { readonly outcome: "rejected"; readonly reason: string }
	| { readonly outcome: "error"; readonly message: string }
	| { readonly outcome: "busy" };

export interface CoreUpdateClient {
	checkAndStage(): Promise<CoreUpdateCheckOutcome>;
	getStagedVersion(): string | null;
}

interface VerifiedReleasePayload {
	readonly ok: true;
	readonly assets: readonly ReleaseAsset[];
	readonly rawManifestBytes: Uint8Array;
	readonly sigBase64: string;
	readonly manifest: CoreUpdateManifest;
	readonly verifyOptions: VerifyManifestOptions;
}

function assertAllowedHttpsUrl(rawUrl: string, baseUrl?: string): URL {
	let parsed: URL;
	try {
		parsed = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
	} catch {
		throw new Error(`Invalid download URL: ${rawUrl}`);
	}
	if (parsed.protocol !== "https:") throw new Error(`Refused non-HTTPS URL: ${parsed.protocol}`);
	if (parsed.username || parsed.password) throw new Error("Refused URL with embedded credentials");
	if (parsed.port && parsed.port !== "443")
		throw new Error(`Refused non-standard HTTPS port: ${parsed.port}`);
	if (!ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase())) {
		throw new Error(`Refused untrusted host: ${parsed.hostname}`);
	}
	return parsed;
}

async function fetchWithSafeRedirects(
	initialUrl: string,
	fetchImpl: typeof fetch,
	headers: Readonly<Record<string, string>>,
	timeoutMs: number,
): Promise<Response> {
	let currentUrl = assertAllowedHttpsUrl(initialUrl).toString();
	for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
		const res = await fetchImpl(currentUrl, {
			headers: hop === 0 ? headers : { "User-Agent": headers["User-Agent"] ?? "Drone" },
			signal: AbortSignal.timeout(timeoutMs),
			redirect: "manual",
		});
		if (!REDIRECT_STATUSES.has(res.status)) return res;
		const location = res.headers.get("location")?.trim();
		void res.body?.cancel?.().catch(() => undefined);
		if (!location) throw new Error("Redirect missing Location header");
		currentUrl = assertAllowedHttpsUrl(location, currentUrl).toString();
	}
	throw new Error("Exceeded maximum redirect hops");
}

async function readResponseBytesWithLimit(
	res: Response,
	maxBytes: number,
	label: string,
	expectedTotalBytes?: number,
	onProgress?: (percent: number) => void,
): Promise<Uint8Array> {
	const headerLen = Number(res.headers.get("content-length") ?? "0");
	if (Number.isFinite(headerLen) && headerLen > maxBytes) {
		throw new Error(`${label} exceeds size limit (${maxBytes} bytes)`);
	}
	const totalBytes = expectedTotalBytes ?? (Number.isFinite(headerLen) && headerLen > 0 ? headerLen : 0);
	if (!res.body) {
		const buf = new Uint8Array(await res.arrayBuffer());
		if (buf.byteLength > maxBytes) throw new Error(`${label} exceeds size limit (${maxBytes} bytes)`);
		onProgress?.(100);
		return buf;
	}
	const chunks: Buffer[] = [];
	let received = 0;
	let lastPercent = -1;
	for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
		received += chunk.byteLength;
		if (received > maxBytes) throw new Error(`${label} exceeds size limit (${maxBytes} bytes)`);
		chunks.push(Buffer.from(chunk));
		if (onProgress && totalBytes > 0) {
			const percent = Math.min(100, Math.round((received / totalBytes) * 100));
			if (percent !== lastPercent) {
				lastPercent = percent;
				onProgress(percent);
			}
		}
	}
	return Buffer.concat(chunks);
}

function parseReleaseAssets(raw: unknown): readonly ReleaseAsset[] {
	if (!raw || typeof raw !== "object" || !Array.isArray((raw as { assets?: unknown }).assets)) return [];
	const list: ReleaseAsset[] = [];
	for (const item of (raw as { assets: unknown[] }).assets) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		if (typeof rec.name === "string" && typeof rec.browser_download_url === "string") {
			list.push({ name: rec.name, browser_download_url: rec.browser_download_url });
		}
	}
	return list;
}

interface DownloadAssetRequest {
	readonly url: string;
	readonly maxBytes: number;
	readonly timeoutMs: number;
	readonly label: string;
	readonly expectedTotalBytes?: number;
	readonly onProgress?: (percent: number) => void;
}

async function downloadAsset(deps: CoreUpdateClientDeps, req: DownloadAssetRequest): Promise<Uint8Array> {
	const res = await fetchWithSafeRedirects(
		req.url,
		deps.fetchImpl,
		{ "User-Agent": `Drone/${deps.coreVersion}` },
		req.timeoutMs,
	);
	if (!res.ok) throw new Error(`Failed to download ${req.label} (HTTP ${res.status})`);
	return readResponseBytesWithLimit(res, req.maxBytes, req.label, req.expectedTotalBytes, req.onProgress);
}

function evaluateVerifiedManifest(
	deps: CoreUpdateClientDeps,
	verified: ReturnType<typeof verifySignedManifest>,
	activeState: ReturnType<typeof readActiveCoreState>,
): CoreUpdateCheckOutcome | null {
	const rejectSeq = (seq: number): CoreUpdateCheckOutcome => ({
		outcome: "rejected",
		reason: `manifest seq ${seq} rejected by highWaterSeq ${activeState.highWaterSeq}`,
	});
	if (!verified.ok) {
		if (verified.code === "shell-incompatible" && verified.manifest) {
			if (semverGte(deps.coreVersion, verified.manifest.version)) return { outcome: "up-to-date" };
			if (verified.manifest.seq <= activeState.highWaterSeq) return rejectSeq(verified.manifest.seq);
			deps.onLog?.("info", "core update requires full shell upgrade", {
				version: verified.manifest.version,
				reason: verified.reason,
			});
			return { outcome: "shell-required", version: verified.manifest.version, reason: verified.reason };
		}
		deps.onLog?.("warn", "core update manifest rejected", { reason: verified.reason });
		return { outcome: "rejected", reason: verified.reason };
	}
	if (semverGte(deps.coreVersion, verified.manifest.version)) return { outcome: "up-to-date" };
	if (
		activeState.current?.status === "trial" &&
		activeState.current.slotId === verified.slotId &&
		!activeState.quarantined.includes(verified.slotId)
	) {
		const autoRestartPending = deps.getAutoRestartEnabled?.() ?? true;
		return {
			outcome: "staged",
			version: verified.manifest.version,
			slotId: verified.slotId,
			autoRestartPending,
		};
	}
	if (verified.manifest.seq <= activeState.highWaterSeq) return rejectSeq(verified.manifest.seq);
	return null;
}

async function fetchReleaseAndVerify(
	deps: CoreUpdateClientDeps,
	releaseApiUrl: string,
): Promise<CoreUpdateCheckOutcome | VerifiedReleasePayload> {
	const releaseRes = await fetchWithSafeRedirects(
		releaseApiUrl,
		deps.fetchImpl,
		{ Accept: "application/vnd.github+json", "User-Agent": `Drone/${deps.coreVersion}` },
		METADATA_TIMEOUT_MS,
	);
	if (!releaseRes.ok)
		return { outcome: "error", message: `Release query failed (HTTP ${releaseRes.status})` };
	const releaseBytes = await readResponseBytesWithLimit(releaseRes, MAX_MANIFEST_BYTES, "release metadata");
	const assets = parseReleaseAssets(JSON.parse(Buffer.from(releaseBytes).toString("utf8")));
	const manifestAsset = assets.find((a) => a.name === MANIFEST_FILENAME);
	const sigAsset = assets.find((a) => a.name === MANIFEST_SIG_FILENAME);
	if (!manifestAsset || !sigAsset) return { outcome: "no-core-assets" };

	const [rawManifestBytes, rawSigBytes] = await Promise.all([
		downloadAsset(deps, {
			url: manifestAsset.browser_download_url,
			maxBytes: MAX_MANIFEST_BYTES,
			timeoutMs: METADATA_TIMEOUT_MS,
			label: MANIFEST_FILENAME,
		}),
		downloadAsset(deps, {
			url: sigAsset.browser_download_url,
			maxBytes: MAX_SIG_BYTES,
			timeoutMs: METADATA_TIMEOUT_MS,
			label: MANIFEST_SIG_FILENAME,
		}),
	]);
	const sigBase64 = Buffer.from(rawSigBytes).toString("utf8").trim();
	const activeState = readActiveCoreState(deps.baseDir, deps.shellVersion);
	const verifyOptions: VerifyManifestOptions = {
		currentShellAbi: deps.shellAbi,
		shellVersion: deps.shellVersion,
		highWaterSeq: activeState.highWaterSeq,
		quarantined: activeState.quarantined,
		publicKeys: deps.publicKeys,
		nowMs: deps.nowMs?.(),
	};
	const verified = verifySignedManifest(rawManifestBytes, sigBase64, {
		...verifyOptions,
		allowEqualSeq: true,
	});
	const early = evaluateVerifiedManifest(deps, verified, activeState);
	if (early) return early;
	if (!verified.ok) return { outcome: "rejected", reason: verified.reason };
	return { ok: true, assets, rawManifestBytes, sigBase64, manifest: verified.manifest, verifyOptions };
}

async function downloadAndStageTarball(
	deps: CoreUpdateClientDeps,
	verified: VerifiedReleasePayload,
): Promise<CoreUpdateCheckOutcome> {
	const { assets, rawManifestBytes, sigBase64, manifest, verifyOptions } = verified;
	if (manifest.asset.size > MAX_TARBALL_BYTES) {
		return { outcome: "rejected", reason: `tarball exceeds ${MAX_TARBALL_BYTES} byte cap` };
	}
	const tarballAsset = assets.find((a) => a.name === manifest.asset.filename);
	if (!tarballAsset)
		return { outcome: "rejected", reason: `missing tarball asset: ${manifest.asset.filename}` };

	deps.onProgress?.(0, manifest.version);
	const tarballBytes = await downloadAsset(deps, {
		url: tarballAsset.browser_download_url,
		maxBytes: MAX_TARBALL_BYTES,
		timeoutMs: TARBALL_TIMEOUT_MS,
		label: manifest.asset.filename,
		expectedTotalBytes: manifest.asset.size,
		onProgress: (percent) => deps.onProgress?.(percent, manifest.version),
	});
	const staged = stageVerifiedCoreTarball({
		baseDir: deps.baseDir,
		rawManifestBytes,
		sigBase64,
		tarballBytes,
		verifyOptions,
	});
	if (!staged.ok) {
		deps.onLog?.("warn", "core update tarball staging rejected", { reason: staged.reason });
		return { outcome: "rejected", reason: staged.reason };
	}
	const { version, seq, shellAbi } = staged.manifest;
	activateStagedSlotAsTrial(
		deps.baseDir,
		{ slotId: staged.slotId, version, seq, shellAbi },
		deps.shellVersion,
	);
	const autoRestartPending = deps.getAutoRestartEnabled?.() ?? true;
	deps.onLog?.("info", "core update slot staged as trial", {
		version,
		slotId: staged.slotId,
		autoRestartPending,
	});
	return { outcome: "staged", version, slotId: staged.slotId, autoRestartPending };
}

/**
 * Dependency-injected client for checking, verifying, downloading, and staging
 * Ed25519-signed core hot-update bundles from GitHub Releases.
 */
export function createCoreUpdateClient(deps: CoreUpdateClientDeps): CoreUpdateClient {
	const releaseApiUrl = deps.releaseApiUrl ?? LATEST_RELEASE_API_URL;
	const state: {
		inFlight: Promise<CoreUpdateCheckOutcome> | null;
		staged: { readonly version: string; readonly slotId: string } | null;
	} = { inFlight: null, staged: null };

	const runCheck = async (): Promise<CoreUpdateCheckOutcome> => {
		if (state.staged) {
			const autoRestartPending = deps.getAutoRestartEnabled?.() ?? true;
			return { outcome: "staged", ...state.staged, autoRestartPending };
		}
		const verified = await fetchReleaseAndVerify(deps, releaseApiUrl);
		const res = "ok" in verified ? await downloadAndStageTarball(deps, verified) : verified;
		if (res.outcome === "staged") state.staged = { version: res.version, slotId: res.slotId };
		return res;
	};

	return {
		checkAndStage(): Promise<CoreUpdateCheckOutcome> {
			if (state.inFlight) return Promise.resolve({ outcome: "busy" });
			const run = runCheck()
				.catch((error): CoreUpdateCheckOutcome => {
					const message = error instanceof Error ? error.message : String(error);
					deps.onLog?.("warn", "core update check failed", { message });
					return { outcome: "error", message };
				})
				.finally(() => {
					state.inFlight = null;
				});
			state.inFlight = run;
			return run;
		},
		getStagedVersion: () => state.staged?.version ?? null,
	};
}
