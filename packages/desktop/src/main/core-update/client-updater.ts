import { tryStageIncrementalTier } from "./client-updater-diff";
import { activateStagedSlotAsTrial, readActiveCoreState } from "./slots";
import {
	type ActiveCoreState,
	type CoreUpdateManifest,
	MANIFEST_FILENAME,
	MANIFEST_SIG_FILENAME,
	semverGte,
} from "./types";
import { stageVerifiedCoreTarball, type VerifyManifestOptions, verifySignedManifest } from "./verifier";

export const LATEST_RELEASE_API_URL = "https://api.github.com/repos/Gyoungwe/Drone/releases/latest";
export const LATEST_RELEASE_DOWNLOAD_BASE = "https://github.com/Gyoungwe/Drone/releases/latest/download";
export const RELEASE_TAG_DOWNLOAD_BASE = "https://github.com/Gyoungwe/Drone/releases/download";
const ALLOWED_HOSTS = new Set([
	"api.github.com",
	"github.com",
	"objects.githubusercontent.com",
	"release-assets.githubusercontent.com",
]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const META_TIMEOUT_MS = 15_000;
const TAR_TIMEOUT_MS = 120_000;
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_SIG_BYTES = 4 * 1024;
export const MAX_TARBALL_BYTES = 64 * 1024 * 1024;

export interface CoreUpdateClientDeps {
	readonly baseDir: string;
	readonly shellVersion: string;
	readonly coreVersion: string;
	readonly shellAbi: string;
	readonly fetchImpl: typeof fetch;
	readonly publicKeys?: Readonly<Record<string, string>>;
	readonly releaseApiUrl?: string;
	readonly manifestBaseUrl?: string;
	readonly releaseDownloadBaseUrl?: string;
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
	readonly resolveAssetUrl: (filename: string) => string | null;
	readonly activeState: ActiveCoreState;
	readonly rawManifestBytes: Uint8Array;
	readonly sigBase64: string;
	readonly manifest: CoreUpdateManifest;
	readonly verifyOptions: VerifyManifestOptions;
}

type FetchedManifest =
	| CoreUpdateCheckOutcome
	| {
			readonly ok: true;
			readonly rawManifestBytes: Uint8Array;
			readonly rawSigBytes: Uint8Array;
			readonly resolveAssetUrl: (filename: string, version: string) => string | null;
	  };

const cancelBody = (res: Response): void => {
	void res.body?.cancel?.().catch(() => undefined);
};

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
	if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase()))
		throw new Error(`Refused untrusted host: ${parsed.hostname}`);
	return parsed;
}

async function fetchSafe(
	deps: CoreUpdateClientDeps,
	initialUrl: string,
	timeoutMs: number,
	extraHeaders?: Readonly<Record<string, string>>,
): Promise<Response> {
	const ua = `Drone/${deps.coreVersion}`;
	let url = assertAllowedHttpsUrl(initialUrl).toString();
	for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
		const res = await deps.fetchImpl(url, {
			headers: hop === 0 ? { "User-Agent": ua, ...extraHeaders } : { "User-Agent": ua },
			signal: AbortSignal.timeout(timeoutMs),
			redirect: "manual",
		});
		if (!REDIRECTS.has(res.status)) return res;
		const location = res.headers.get("location")?.trim();
		cancelBody(res);
		if (!location) throw new Error("Redirect missing Location header");
		url = assertAllowedHttpsUrl(location, url).toString();
	}
	throw new Error("Exceeded maximum redirect hops");
}

async function readBytesWithLimit(
	res: Response,
	maxBytes: number,
	label: string,
	expectedTotal?: number,
	onProgress?: (percent: number) => void,
): Promise<Uint8Array> {
	const headerLen = Number(res.headers.get("content-length") ?? "0");
	if (Number.isFinite(headerLen) && headerLen > maxBytes)
		throw new Error(`${label} exceeds size limit (${maxBytes} bytes)`);
	const total = expectedTotal ?? (Number.isFinite(headerLen) && headerLen > 0 ? headerLen : 0);
	if (!res.body) {
		const buf = new Uint8Array(await res.arrayBuffer());
		if (buf.byteLength > maxBytes) throw new Error(`${label} exceeds size limit (${maxBytes} bytes)`);
		onProgress?.(100);
		return buf;
	}
	const chunks: Buffer[] = [];
	let received = 0;
	let lastPct = -1;
	for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
		received += chunk.byteLength;
		if (received > maxBytes) throw new Error(`${label} exceeds size limit (${maxBytes} bytes)`);
		chunks.push(Buffer.from(chunk));
		if (onProgress && total > 0) {
			const pct = Math.min(100, Math.round((received / total) * 100));
			if (pct !== lastPct) {
				lastPct = pct;
				onProgress(pct);
			}
		}
	}
	return Buffer.concat(chunks);
}

async function downloadAsset(
	deps: CoreUpdateClientDeps,
	url: string,
	maxBytes: number,
	timeoutMs: number,
	label: string,
	expectedTotal?: number,
	onProgress?: (percent: number) => void,
): Promise<Uint8Array> {
	const res = await fetchSafe(deps, url, timeoutMs);
	if (!res.ok) throw new Error(`Failed to download ${label} (HTTP ${res.status})`);
	return readBytesWithLimit(res, maxBytes, label, expectedTotal, onProgress);
}

function evaluateVerifiedManifest(
	deps: CoreUpdateClientDeps,
	verified: ReturnType<typeof verifySignedManifest>,
	activeState: ActiveCoreState,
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
	const cur = activeState.current;
	if (
		cur?.status === "trial" &&
		cur.slotId === verified.slotId &&
		!activeState.quarantined.includes(verified.slotId)
	) {
		return {
			outcome: "staged",
			version: verified.manifest.version,
			slotId: verified.slotId,
			autoRestartPending: deps.getAutoRestartEnabled?.() ?? true,
		};
	}
	return verified.manifest.seq <= activeState.highWaterSeq ? rejectSeq(verified.manifest.seq) : null;
}

async function fetchManifestViaApi(deps: CoreUpdateClientDeps, apiUrl: string): Promise<FetchedManifest> {
	const res = await fetchSafe(deps, apiUrl, META_TIMEOUT_MS, { Accept: "application/vnd.github+json" });
	if (!res.ok) return { outcome: "error", message: `Release query failed (HTTP ${res.status})` };
	const raw = JSON.parse(
		Buffer.from(await readBytesWithLimit(res, MAX_MANIFEST_BYTES, "release metadata")).toString("utf8"),
	) as { assets?: unknown };
	const byName = new Map<string, string>();
	for (const it of Array.isArray(raw?.assets) ? raw.assets : []) {
		if (
			it &&
			typeof it === "object" &&
			typeof it.name === "string" &&
			typeof it.browser_download_url === "string"
		) {
			byName.set(it.name, it.browser_download_url);
		}
	}
	const mUrl = byName.get(MANIFEST_FILENAME);
	const sUrl = byName.get(MANIFEST_SIG_FILENAME);
	if (!mUrl || !sUrl) return { outcome: "no-core-assets" };
	const [rawManifestBytes, rawSigBytes] = await Promise.all([
		downloadAsset(deps, mUrl, MAX_MANIFEST_BYTES, META_TIMEOUT_MS, MANIFEST_FILENAME),
		downloadAsset(deps, sUrl, MAX_SIG_BYTES, META_TIMEOUT_MS, MANIFEST_SIG_FILENAME),
	]);
	return { ok: true, rawManifestBytes, rawSigBytes, resolveAssetUrl: (name) => byName.get(name) ?? null };
}

async function fetchManifestStatic(deps: CoreUpdateClientDeps): Promise<FetchedManifest> {
	const base = (deps.manifestBaseUrl ?? LATEST_RELEASE_DOWNLOAD_BASE).replace(/\/+$/u, "");
	const [mRes, sRes] = await Promise.all([
		fetchSafe(deps, `${base}/${MANIFEST_FILENAME}`, META_TIMEOUT_MS),
		fetchSafe(deps, `${base}/${MANIFEST_SIG_FILENAME}`, META_TIMEOUT_MS),
	]);
	if (!mRes.ok || !sRes.ok) {
		cancelBody(mRes);
		cancelBody(sRes);
		if (mRes.status === 404 || sRes.status === 404) return { outcome: "no-core-assets" };
		const label = !mRes.ok ? MANIFEST_FILENAME : MANIFEST_SIG_FILENAME;
		return {
			outcome: "error",
			message: `Failed to download ${label} (HTTP ${!mRes.ok ? mRes.status : sRes.status})`,
		};
	}
	const [rawManifestBytes, rawSigBytes] = await Promise.all([
		readBytesWithLimit(mRes, MAX_MANIFEST_BYTES, MANIFEST_FILENAME),
		readBytesWithLimit(sRes, MAX_SIG_BYTES, MANIFEST_SIG_FILENAME),
	]);
	const dlBase = (deps.releaseDownloadBaseUrl ?? RELEASE_TAG_DOWNLOAD_BASE).replace(/\/+$/u, "");
	return {
		ok: true,
		rawManifestBytes,
		rawSigBytes,
		resolveAssetUrl: (name, ver) => `${dlBase}/v${ver.replace(/^v/u, "")}/${name}`,
	};
}

async function fetchReleaseAndVerify(
	deps: CoreUpdateClientDeps,
): Promise<CoreUpdateCheckOutcome | VerifiedReleasePayload> {
	const fetched = deps.releaseApiUrl
		? await fetchManifestViaApi(deps, deps.releaseApiUrl)
		: await fetchManifestStatic(deps);
	if (!("ok" in fetched)) return fetched;

	const sigBase64 = Buffer.from(fetched.rawSigBytes).toString("utf8").trim();
	const activeState = readActiveCoreState(deps.baseDir, deps.shellVersion);
	const verifyOptions: VerifyManifestOptions = {
		currentShellAbi: deps.shellAbi,
		shellVersion: deps.shellVersion,
		highWaterSeq: activeState.highWaterSeq,
		quarantined: activeState.quarantined,
		publicKeys: deps.publicKeys,
		nowMs: deps.nowMs?.(),
	};
	const verified = verifySignedManifest(fetched.rawManifestBytes, sigBase64, {
		...verifyOptions,
		allowEqualSeq: true,
	});
	const early = evaluateVerifiedManifest(deps, verified, activeState);
	if (early) return early;
	if (!verified.ok) return { outcome: "rejected", reason: verified.reason };
	const version = verified.manifest.version;
	return {
		ok: true,
		resolveAssetUrl: (name) => fetched.resolveAssetUrl(name, version),
		activeState,
		rawManifestBytes: fetched.rawManifestBytes,
		sigBase64,
		manifest: verified.manifest,
		verifyOptions,
	};
}

async function downloadAndStageTarball(
	deps: CoreUpdateClientDeps,
	verified: VerifiedReleasePayload,
): Promise<CoreUpdateCheckOutcome> {
	const { rawManifestBytes, sigBase64, manifest, verifyOptions } = verified;
	deps.onProgress?.(0, manifest.version);
	const download = (url: string, label: string, expectedSize: number) =>
		downloadAsset(deps, url, MAX_TARBALL_BYTES, TAR_TIMEOUT_MS, label, expectedSize, (p) =>
			deps.onProgress?.(p, manifest.version),
		);
	let staged = await tryStageIncrementalTier({
		baseDir: deps.baseDir,
		maxTarballBytes: MAX_TARBALL_BYTES,
		verified,
		download,
		onLog: deps.onLog,
	});
	if (!staged) {
		if (manifest.asset.size > MAX_TARBALL_BYTES)
			return { outcome: "rejected", reason: `tarball exceeds ${MAX_TARBALL_BYTES} byte cap` };
		const url = verified.resolveAssetUrl(manifest.asset.filename);
		if (!url) return { outcome: "rejected", reason: `missing tarball asset: ${manifest.asset.filename}` };
		const tarballBytes = await download(url, manifest.asset.filename, manifest.asset.size);
		staged = stageVerifiedCoreTarball({
			baseDir: deps.baseDir,
			rawManifestBytes,
			sigBase64,
			tarballBytes,
			verifyOptions,
		});
	}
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

/** Dependency-injected client for checking, verifying, downloading, and staging Ed25519-signed core hot-updates. */
export function createCoreUpdateClient(deps: CoreUpdateClientDeps): CoreUpdateClient {
	let inFlight: Promise<CoreUpdateCheckOutcome> | null = null;
	let staged: { readonly version: string; readonly slotId: string } | null = null;
	const runCheck = async (): Promise<CoreUpdateCheckOutcome> => {
		if (staged)
			return { outcome: "staged", ...staged, autoRestartPending: deps.getAutoRestartEnabled?.() ?? true };
		const verified = await fetchReleaseAndVerify(deps);
		const res = "ok" in verified ? await downloadAndStageTarball(deps, verified) : verified;
		if (res.outcome === "staged") staged = { version: res.version, slotId: res.slotId };
		return res;
	};
	return {
		checkAndStage(): Promise<CoreUpdateCheckOutcome> {
			if (inFlight) return Promise.resolve({ outcome: "busy" });
			inFlight = runCheck()
				.catch((error): CoreUpdateCheckOutcome => {
					const message = error instanceof Error ? error.message : String(error);
					deps.onLog?.("warn", "core update check failed", { message });
					return { outcome: "error", message };
				})
				.finally(() => {
					inFlight = null;
				});
			return inFlight;
		},
		getStagedVersion: () => staged?.version ?? null,
	};
}
