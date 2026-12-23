import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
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
	DEFAULT_ROLLING_DOWNLOAD_BASE_URL,
	extractUpdateHttpStatus,
	resolveLatestReleaseTagViaWebRedirect,
} from "../nsh-updater-release";
import type { SlotSelfCheckFn } from "../nsh-updater-self-check";
import {
	type HotSlotsState,
	readHotSlotsState,
	resolveHotSlotsDir,
	writeHotSlotsStateAtomic,
} from "../nsh-updater-slots";
import type { UiHotSwapParams, UiHotSwapResult } from "../nsh-updater-ui";
import {
	type HomebrewUpgradeResult,
	type InstallMethod,
	type NshHostContext,
	NshHostError,
	type UpdateChannel,
	type UpdateProgressStage,
	type UpdateStatusSnapshot,
} from "../types";

const execFileAsync = promisify(execFile);
const HOMEBREW_UPGRADE_ARGS = ["upgrade", "--cask", "gyoungwe/drone/drone"] as const;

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
	readonly selfCheckImpl?: SlotSelfCheckFn;
	readonly uiHotUpdateImpl?: (params: UiHotSwapParams) => UiHotSwapResult;
}

export interface RemoteHotBundle {
	readonly latestVersion: string;
	readonly releaseNotes: string;
	readonly rawManifestBytes: Buffer | null;
	readonly sigBase64: string | null;
	readonly tarballUrl: string | null;
	readonly uiTarballUrl?: string | null;
	readonly uiPackageUrl?: string | null;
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
	if (!state.activeSlot || !state.activeVersion) return shellVersion;
	try {
		return compareSemver(state.activeVersion, shellVersion) >= 0 ? state.activeVersion : shellVersion;
	} catch {
		return shellVersion;
	}
}

export function effectiveHighWaterSeq(state: HotSlotsState, channel: UpdateChannel): number {
	return channel === "rolling" ? (state.rollingHighWaterSeq ?? 0) : state.highWaterSeq;
}

export function isManifestChannelCompatible(manifest: NshHotManifest, channel: UpdateChannel): boolean {
	if (channel === "rolling") return manifest.channel === "rolling";
	return manifest.channel !== "rolling";
}

export function isHotUpdateEligible(
	manifest: NshHotManifest,
	currentVersion: string,
	shellVersion: string,
	state: HotSlotsState,
	channel: UpdateChannel,
): boolean {
	if (!isManifestChannelCompatible(manifest, channel)) return false;
	if (compareSemver(shellVersion, manifest.minShellVersion) < 0) return false;
	if (compareSemver(manifest.version, shellVersion) < 0) return false;
	if (manifest.seq <= effectiveHighWaterSeq(state, channel)) return false;
	const cmpCurrent = compareSemver(manifest.version, currentVersion);
	if (cmpCurrent > 0) return true;
	return channel === "rolling" && cmpCurrent === 0;
}

export function buildUpdateStatus(
	shellVersion: string,
	state: HotSlotsState,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): UpdateStatusSnapshot {
	const currentVersion = effectiveVersion(shellVersion, state);
	const runningHotSlot = env.DRONE_ACTIVE_HOT_SLOT?.trim() || null;
	const channel: UpdateChannel = state.channel ?? "stable";
	const hasNewerVersion = compareSemver(currentVersion, shellVersion) > 0;
	const hasPendingRollingSlot =
		channel === "rolling" &&
		state.activeVersion !== null &&
		compareSemver(state.activeVersion, shellVersion) >= 0;
	return {
		currentVersion,
		shellVersion,
		installMethod: detectInstallMethod(env, platform),
		activeSlot: state.activeSlot,
		previousSlot: state.previousSlot,
		highWaterSeq: effectiveHighWaterSeq(state, channel),
		homebrewAvailable: findHomebrewBinary(env, platform) !== null,
		lastCheckedAt: state.lastCheckedAt,
		lastAppliedAt: state.lastAppliedAt,
		lastResult: state.lastCheckResult ?? null,
		restartRecommended:
			state.activeSlot !== null &&
			(hasNewerVersion || hasPendingRollingSlot) &&
			runningHotSlot !== state.activeSlot,
		channel,
		activeSeq: state.activeSeq ?? 0,
		activeCommitSha: state.activeCommitSha ?? null,
		uiHotApplied: state.uiHotApplied ?? false,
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
	return name && SAFE_FILENAME_RE.test(name) && name !== "." && !name.includes("..") ? name : null;
}

function resolveAssetUrl(
	baseUrl: string,
	rawName: unknown,
	allowLoopback: boolean,
	suffix?: string,
): string | null {
	const name = sanitizeBundleFilename(rawName);
	if (!name || (suffix && (!name.endsWith(suffix) || name.length <= suffix.length))) return null;
	const full = `${baseUrl}/${name}`;
	return allowLoopback ? full : assertAllowedUpdateUrl(full).href;
}

async function fetchLoopbackBundle(base: string, fetchImpl?: UpdateFetch): Promise<RemoteHotBundle> {
	const fetchOpts = { fetchImpl, maxBytes: MAX_MANIFEST_BYTES, allowLoopbackBaseUrl: base };
	const rawManifestBytes = await fetchAllowlistedBytes(`${base}/${NSH_HOT_MANIFEST_FILENAME}`, fetchOpts);
	const sigBytes = await fetchAllowlistedBytes(`${base}/${NSH_HOT_MANIFEST_SIG_FILENAME}`, fetchOpts);
	const parsed = safeParseManifestPartial(rawManifestBytes);
	const latestVersion =
		typeof parsed.version === "string" ? parsed.version.trim().replace(/^v/, "") : "0.0.0";
	const uiPackageUrl = resolveAssetUrl(base, parsed.uiPackage?.filename, true, ".nshpkg");
	return {
		latestVersion,
		releaseNotes: typeof parsed.notes === "string" ? parsed.notes : "",
		rawManifestBytes,
		sigBase64: sigBytes.toString("utf8").trim(),
		tarballUrl: resolveAssetUrl(base, parsed.bundle?.filename, true),
		uiTarballUrl: resolveAssetUrl(base, parsed.uiBundle?.filename, true),
		...(uiPackageUrl ? { uiPackageUrl } : {}),
		loopbackBaseUrl: base,
	};
}

export async function fetchRemoteHotBundle(
	env: NodeJS.ProcessEnv,
	fetchImpl?: UpdateFetch,
	channel: UpdateChannel = "stable",
): Promise<RemoteHotBundle> {
	const rawBase = env.DRONE_UPDATE_BASE_URL?.trim();
	if (rawBase && isLoopbackUpdateBaseUrl(rawBase)) {
		return fetchLoopbackBundle(rawBase.replace(/\/+$/, ""), fetchImpl);
	}
	const opts = { fetchImpl, maxBytes: MAX_MANIFEST_BYTES, env };
	const manifestBaseUrl =
		channel === "rolling" ? DEFAULT_ROLLING_DOWNLOAD_BASE_URL : DEFAULT_LATEST_DOWNLOAD_BASE_URL;
	const [manifestRes, sigRes] = await Promise.allSettled([
		fetchAllowlistedBytes(`${manifestBaseUrl}/${NSH_HOT_MANIFEST_FILENAME}`, opts),
		fetchAllowlistedBytes(`${manifestBaseUrl}/${NSH_HOT_MANIFEST_SIG_FILENAME}`, opts),
	]);
	if (manifestRes.status === "rejected") {
		if (extractUpdateHttpStatus(manifestRes.reason) === 404) {
			if (channel === "rolling") {
				return {
					latestVersion: "",
					releaseNotes: "",
					rawManifestBytes: null,
					sigBase64: null,
					tarballUrl: null,
					uiTarballUrl: null,
				};
			}
			const { latestVersion } = await resolveLatestReleaseTagViaWebRedirect({ fetchImpl });
			return { latestVersion, releaseNotes: "", rawManifestBytes: null, sigBase64: null, tarballUrl: null };
		}
		throw manifestRes.reason;
	}
	if (sigRes.status === "rejected") throw sigRes.reason;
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
	const assetBaseUrl =
		channel === "rolling"
			? DEFAULT_ROLLING_DOWNLOAD_BASE_URL
			: `${DEFAULT_RELEASE_DOWNLOAD_BASE_URL}/v${latestVersion}`;
	const uiTarballUrl = resolveAssetUrl(assetBaseUrl, parsed.uiBundle?.filename, false);
	const uiPackageUrl = resolveAssetUrl(assetBaseUrl, parsed.uiPackage?.filename, false, ".nshpkg");
	return {
		latestVersion,
		releaseNotes: typeof parsed.notes === "string" ? parsed.notes : "",
		rawManifestBytes,
		sigBase64,
		tarballUrl: resolveAssetUrl(assetBaseUrl, parsed.bundle?.filename, false),
		...(uiTarballUrl ? { uiTarballUrl } : {}),
		...(uiPackageUrl ? { uiPackageUrl } : {}),
	};
}

function clearHomebrewUpgradeFlag(slotsDir: string): HotSlotsState {
	const prev = readHotSlotsState(slotsDir);
	if (!prev.lastCheckResult) return prev;
	const next: HotSlotsState = {
		...prev,
		lastCheckResult: {
			...prev.lastCheckResult,
			homebrewUpgradeAvailable: false,
			updateAvailable: prev.lastCheckResult.hotUpdateAvailable,
		},
	};
	writeHotSlotsStateAtomic(slotsDir, next);
	return next;
}

export async function runHomebrewUpgrade(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): Promise<HomebrewUpgradeResult> {
	if (detectInstallMethod(env, platform) !== "homebrew-cask") {
		throw new NshHostError(
			"HOMEBREW_UNAVAILABLE",
			"Homebrew Cask upgrade is only available for homebrew-cask installations",
		);
	}
	const brewBin = findHomebrewBinary(env, platform);
	if (!brewBin) {
		throw new NshHostError("HOMEBREW_UNAVAILABLE", "Homebrew is only available on macOS with brew installed");
	}
	const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
	const shellVersion = resolveShellVersion(opts, env);
	emitUpdateProgress(ctx, "downloading", 30, "Running brew upgrade --cask gyoungwe/drone/drone");
	try {
		const { stdout, stderr } = await execFileAsync(brewBin, [...HOMEBREW_UPGRADE_ARGS], {
			timeout: 180_000,
			maxBuffer: 4 * 1024 * 1024,
			env: { ...env, HOMEBREW_NO_AUTO_UPDATE: "1" },
		});
		const status = buildUpdateStatus(shellVersion, clearHomebrewUpgradeFlag(slotsDir), env, platform);
		emitUpdateProgress(ctx, "done", 100, "Homebrew Cask upgrade finished");
		return {
			ok: true,
			command: [brewBin, ...HOMEBREW_UPGRADE_ARGS],
			stdout: String(stdout ?? ""),
			stderr: String(stderr ?? ""),
			exitCode: 0,
			status,
		};
	} catch (error) {
		const err = error as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown };
		const reason = typeof err.message === "string" ? err.message : "Homebrew upgrade failed";
		const status = buildUpdateStatus(shellVersion, readHotSlotsState(slotsDir), env, platform);
		emitUpdateProgress(ctx, "error", 100, reason);
		return {
			ok: false,
			command: [brewBin, ...HOMEBREW_UPGRADE_ARGS],
			stdout: String(err.stdout ?? ""),
			stderr: String(err.stderr ?? ""),
			exitCode: typeof err.code === "number" ? err.code : 1,
			status,
			reason,
		};
	}
}
