import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertAllowedUpdateUrl,
	compareSemver,
	fetchAllowlistedBytes,
	type UpdateFetch,
} from "../nsh-updater";
import {
	isLoopbackUpdateBaseUrl,
	NSH_HOT_MANIFEST_FILENAME,
	NSH_HOT_MANIFEST_SIG_FILENAME,
	type NshHotManifest,
} from "../nsh-updater-crypto";
import {
	DEFAULT_LATEST_DOWNLOAD_BASE_URL,
	DEFAULT_RELEASE_DOWNLOAD_BASE_URL,
	extractUpdateHttpStatus,
	resolveLatestReleaseTagViaWebRedirect,
} from "../nsh-updater-release";
import type { HotSlotsState } from "../nsh-updater-slots";
import {
	type InstallMethod,
	type NshHostContext,
	NshHostError,
	type UpdateProgressStage,
	type UpdateStatusSnapshot,
} from "../types";

const MAX_MANIFEST_BYTES = 1024 * 1024;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;
const CASKROOM_DIRS = ["/opt/homebrew/Caskroom/drone", "/usr/local/Caskroom/drone"] as const;
const BREW_PATHS = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"] as const;

export interface UpdateHandlerOptions {
	readonly fetchImpl?: UpdateFetch;
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly shellVersion?: string;
	readonly cwd?: string;
	readonly moduleUrl?: string;
}

export interface RemoteHotBundle {
	readonly latestVersion: string;
	readonly releaseNotes: string;
	readonly rawManifestBytes: Buffer | null;
	readonly sigBase64: string | null;
	readonly tarballUrl: string | null;
	readonly loopbackBaseUrl?: string;
}

function readDroneRootPackageVersion(file: string): string | null {
	if (!existsSync(file)) return null;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as {
			name?: unknown;
			version?: unknown;
			workspaces?: unknown;
		};
		if (parsed.name !== "drone" || !Array.isArray(parsed.workspaces)) return null;
		const v = typeof parsed.version === "string" ? parsed.version.trim().replace(/^v/, "") : "";
		return /^\d+\.\d+\.\d+/.test(v) ? v : null;
	} catch {
		return null;
	}
}

export function resolveShellVersion(opts: UpdateHandlerOptions, env: NodeJS.ProcessEnv): string {
	const explicit = (opts.shellVersion ?? env.DRONE_SHELL_VERSION ?? "").trim().replace(/^v/, "");
	if (explicit && /^\d+\.\d+\.\d+/.test(explicit)) return explicit;
	const candidates: string[] = [];
	try {
		candidates.push(fileURLToPath(new URL("../../../../../package.json", opts.moduleUrl ?? import.meta.url)));
	} catch {
		// Non-file module URL; fall through to cwd candidates and default fallback.
	}
	const baseCwd = opts.cwd ?? process.cwd();
	for (const rel of ["package.json", "../package.json", "../../package.json", "../../../package.json"]) {
		candidates.push(resolve(baseCwd, rel));
	}
	for (const file of candidates) {
		const version = readDroneRootPackageVersion(file);
		if (version) return version;
	}
	return "0.40.0";
}

export function findHomebrewBinary(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
	const testBin = env.DRONE_HOMEBREW_TEST_BIN?.trim();
	if (testBin && existsSync(testBin)) return testBin;
	if (platform !== "darwin") return null;
	return BREW_PATHS.find((p) => existsSync(p)) ?? null;
}

export function detectInstallMethod(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): InstallMethod {
	const override = env.DRONE_INSTALL_METHOD?.trim();
	if (
		override === "homebrew-cask" ||
		override === "dmg-portable" ||
		override === "windows-portable" ||
		override === "dev"
	) {
		return override;
	}
	if (platform === "darwin") {
		if (CASKROOM_DIRS.some((dir) => existsSync(dir))) return "homebrew-cask";
		if (env.DRONE_NSH_PACKAGED === "1" || process.execPath.includes(".app/Contents/")) return "dmg-portable";
	}
	if (platform === "win32") {
		if (
			env.DRONE_NSH_PACKAGED === "1" ||
			/[\\/]resources[\\/]runtime[\\/]node\.exe$/i.test(process.execPath)
		) {
			return "windows-portable";
		}
	}
	return "dev";
}

export function effectiveVersion(shellVersion: string, state: HotSlotsState): string {
	if (!state.activeVersion) return shellVersion;
	try {
		return compareSemver(state.activeVersion, shellVersion) >= 0 ? state.activeVersion : shellVersion;
	} catch {
		return shellVersion;
	}
}

export function buildUpdateStatus(
	shellVersion: string,
	state: HotSlotsState,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): UpdateStatusSnapshot {
	const currentVersion = effectiveVersion(shellVersion, state);
	const runningHotSlot = env.DRONE_ACTIVE_HOT_SLOT?.trim() || null;
	return {
		currentVersion,
		shellVersion,
		installMethod: detectInstallMethod(env, platform),
		activeSlot: state.activeSlot,
		previousSlot: state.previousSlot,
		highWaterSeq: state.highWaterSeq,
		homebrewAvailable: findHomebrewBinary(env, platform) !== null,
		lastCheckedAt: state.lastCheckedAt,
		lastAppliedAt: state.lastAppliedAt,
		lastResult: state.lastCheckResult ?? null,
		restartRecommended:
			state.activeSlot !== null &&
			compareSemver(currentVersion, shellVersion) > 0 &&
			runningHotSlot !== state.activeSlot,
	};
}

export const emitUpdateProgress = (
	ctx: NshHostContext,
	stage: UpdateProgressStage,
	percent: number,
	message: string,
	version?: string,
) => ctx.emitEvent({ type: "update_progress", stage, percent, message, ...(version ? { version } : {}) });

function safeParseManifestPartial(rawManifestBytes: Buffer): Partial<NshHotManifest> {
	try {
		const parsed = JSON.parse(rawManifestBytes.toString("utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Partial<NshHotManifest>)
			: {};
	} catch {
		return {};
	}
}

function sanitizeBundleFilename(raw: unknown): string | null {
	const name = typeof raw === "string" ? raw.trim() : "";
	if (!name || !SAFE_FILENAME_RE.test(name) || name === "." || name === "..") return null;
	return name;
}

async function fetchLoopbackBundle(base: string, fetchImpl?: UpdateFetch): Promise<RemoteHotBundle> {
	const fetchOpts = { fetchImpl, maxBytes: MAX_MANIFEST_BYTES, allowLoopbackBaseUrl: base };
	const rawManifestBytes = await fetchAllowlistedBytes(`${base}/${NSH_HOT_MANIFEST_FILENAME}`, fetchOpts);
	const sigBytes = await fetchAllowlistedBytes(`${base}/${NSH_HOT_MANIFEST_SIG_FILENAME}`, fetchOpts);
	const parsed = safeParseManifestPartial(rawManifestBytes);
	const latestVersion =
		typeof parsed.version === "string" ? parsed.version.trim().replace(/^v/, "") : "0.0.0";
	const filename = sanitizeBundleFilename(parsed.bundle?.filename);
	return {
		latestVersion,
		releaseNotes: typeof parsed.notes === "string" ? parsed.notes : "",
		rawManifestBytes,
		sigBase64: sigBytes.toString("utf8").trim(),
		tarballUrl: filename ? `${base}/${filename}` : null,
		loopbackBaseUrl: base,
	};
}

export async function fetchRemoteHotBundle(
	env: NodeJS.ProcessEnv,
	fetchImpl?: UpdateFetch,
): Promise<RemoteHotBundle> {
	const rawBase = env.DRONE_UPDATE_BASE_URL?.trim();
	if (rawBase && isLoopbackUpdateBaseUrl(rawBase)) {
		return fetchLoopbackBundle(rawBase.replace(/\/+$/, ""), fetchImpl);
	}
	const opts = { fetchImpl, maxBytes: MAX_MANIFEST_BYTES, env };
	const [manifestRes, sigRes] = await Promise.allSettled([
		fetchAllowlistedBytes(`${DEFAULT_LATEST_DOWNLOAD_BASE_URL}/${NSH_HOT_MANIFEST_FILENAME}`, opts),
		fetchAllowlistedBytes(`${DEFAULT_LATEST_DOWNLOAD_BASE_URL}/${NSH_HOT_MANIFEST_SIG_FILENAME}`, opts),
	]);
	if (manifestRes.status === "rejected") {
		if (extractUpdateHttpStatus(manifestRes.reason) === 404) {
			const { latestVersion } = await resolveLatestReleaseTagViaWebRedirect({ fetchImpl });
			return { latestVersion, releaseNotes: "", rawManifestBytes: null, sigBase64: null, tarballUrl: null };
		}
		throw manifestRes.reason;
	}
	if (sigRes.status === "rejected") {
		throw sigRes.reason;
	}
	const rawManifestBytes = manifestRes.value;
	const sigBase64 = sigRes.value.toString("utf8").trim();
	if (!sigBase64) {
		throw new NshHostError("UPDATE_VERIFY_FAILED", "Hot-update manifest signature is empty");
	}
	const parsed = safeParseManifestPartial(rawManifestBytes);
	const latestVersion = typeof parsed.version === "string" ? parsed.version.trim().replace(/^v/, "") : "";
	try {
		compareSemver(latestVersion, "0.0.0");
	} catch {
		throw new NshHostError("UPDATE_INVALID_PAYLOAD", "Hot-update manifest missing valid semver version");
	}
	const safeBundleName = sanitizeBundleFilename(parsed.bundle?.filename);
	const tarballUrl = safeBundleName
		? assertAllowedUpdateUrl(`${DEFAULT_RELEASE_DOWNLOAD_BASE_URL}/v${latestVersion}/${safeBundleName}`).href
		: null;
	return {
		latestVersion,
		releaseNotes: typeof parsed.notes === "string" ? parsed.notes : "",
		rawManifestBytes,
		sigBase64,
		tarballUrl,
	};
}
