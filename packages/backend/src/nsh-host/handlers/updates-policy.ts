import { compareSemver } from "../nsh-updater";
import type { NshHotManifest } from "../nsh-updater-crypto";
import type { HotSlotsState } from "../nsh-updater-slots";
import { isUpdateSkipped } from "../nsh-updater-staged";
import type { UpdateChannel, UpdateCheckResult, UpdateLifecycleStage } from "../types";

export const UI_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
export const CORE_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export const TRUSTED_RELEASES_LATEST_URL = "https://github.com/Gyoungwe/Drone/releases/latest";
const TRUSTED_RELEASES_TAG_BASE = "https://github.com/Gyoungwe/Drone/releases/tag";
const TRUSTED_RELEASES_DOWNLOAD_BASE = "https://github.com/Gyoungwe/Drone/releases/download";
const STRICT_SEMVER_RE =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
const MAX_VERSION_LEN = 64;
const WINDOWS_LOCK_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export interface TrustedReleaseUrls {
	readonly releaseUrl: string;
	readonly downloadUrl: string;
}

function hasControlOrWhitespace(raw: string): boolean {
	for (let i = 0; i < raw.length; i += 1) {
		const code = raw.charCodeAt(i);
		if (code <= 0x20 || code === 0x7f) return true;
	}
	return false;
}

export function buildTrustedReleaseUrls(
	latestVersion: string,
	platform: NodeJS.Platform,
): TrustedReleaseUrls {
	if (typeof latestVersion !== "string" || hasControlOrWhitespace(latestVersion)) {
		return {
			releaseUrl: TRUSTED_RELEASES_LATEST_URL,
			downloadUrl: TRUSTED_RELEASES_LATEST_URL,
		};
	}
	const clean = latestVersion.startsWith("v") ? latestVersion.slice(1) : latestVersion;
	if (!clean || clean.length > MAX_VERSION_LEN || clean.includes("..") || !STRICT_SEMVER_RE.test(clean)) {
		return {
			releaseUrl: TRUSTED_RELEASES_LATEST_URL,
			downloadUrl: TRUSTED_RELEASES_LATEST_URL,
		};
	}
	const releaseUrl = `${TRUSTED_RELEASES_TAG_BASE}/v${clean}`;
	if (platform === "darwin") {
		return {
			releaseUrl,
			downloadUrl: `${TRUSTED_RELEASES_DOWNLOAD_BASE}/v${clean}/drone-mac-arm64.dmg`,
		};
	}
	if (platform === "win32") {
		return {
			releaseUrl,
			downloadUrl: `${TRUSTED_RELEASES_DOWNLOAD_BASE}/v${clean}/drone-windows-x64.zip`,
		};
	}
	return { releaseUrl, downloadUrl: releaseUrl };
}

export function formatShellUpgradeReason(shellVersion: string, minShellVersion: string): string {
	return `当前应用壳版本 (${shellVersion}) 低于热更新要求的最低版本 (${minShellVersion})，请先下载安装新版安装包 / Shell ${shellVersion} is below required minShellVersion ${minShellVersion}`;
}

export interface ShellUpgradePolicyInput {
	readonly shellVersion: string;
	readonly currentVersion?: string;
	readonly latestVersion: string;
	readonly minShellVersion: string | null;
	readonly verified: boolean;
	readonly hotUpdateAvailable: boolean;
}

function safeCompareSemver(left: string, right: string): -1 | 0 | 1 | null {
	try {
		return compareSemver(left, right);
	} catch {
		return null;
	}
}

export function computeShellUpgradeState(input: ShellUpgradePolicyInput): {
	readonly shellIncompatible: boolean;
	readonly shellUpgradeRequired: boolean;
} {
	const shellCmp =
		input.minShellVersion !== null ? safeCompareSemver(input.shellVersion, input.minShellVersion) : null;
	const shellIncompatible = shellCmp !== null && shellCmp < 0;
	const newerThanShell = (safeCompareSemver(input.latestVersion, input.shellVersion) ?? 0) > 0;
	const newerThanCurrent =
		(safeCompareSemver(input.latestVersion, input.currentVersion ?? input.shellVersion) ?? 0) > 0;
	const shellUpgradeRequired =
		shellIncompatible || (input.verified && newerThanShell && newerThanCurrent && !input.hotUpdateAvailable);
	return { shellIncompatible, shellUpgradeRequired };
}

export function firstNonEmpty(...values: ReadonlyArray<string | null | undefined>): string {
	for (const v of values) {
		if (typeof v === "string" && v.trim().length > 0) return v;
	}
	return "";
}

export function isColdUpgradeSupersedingStaged(
	last: UpdateCheckResult | null | undefined,
	shellVersion: string,
	stagedVersion: string | null | undefined,
): boolean {
	if (!last) return false;
	const isCold =
		last.shellUpgradeRequired ||
		last.homebrewUpgradeAvailable ||
		(last.updateAvailable && !last.hotUpdateAvailable);
	if (!isCold) return false;
	const baseline = stagedVersion || shellVersion;
	return (safeCompareSemver(last.latestVersion, baseline) ?? 0) > 0;
}

export interface HotEligibilityRuntime {
	readonly runningVersion?: string;
	readonly shellBuildNumber?: number;
	readonly runningHostSha256?: string | null;
}

export function isColdCheckSatisfiedByShell(
	last: UpdateCheckResult | null | undefined,
	shellVersion: string | undefined,
): boolean {
	if (!last || !shellVersion) return false;
	const cmpLatest = safeCompareSemver(shellVersion, last.latestVersion);
	if (cmpLatest === null || cmpLatest < 0) return false;
	if (!last.minShellVersion) return true;
	const cmpMin = safeCompareSemver(shellVersion, last.minShellVersion);
	return cmpMin !== null && cmpMin >= 0;
}

export function isSameShellRollingRedundant(
	manifest: NshHotManifest,
	shellVersion: string,
	channel: UpdateChannel,
	runtime?: HotEligibilityRuntime,
): boolean {
	if (channel !== "rolling" || safeCompareSemver(manifest.version, shellVersion) !== 0) return false;
	const shellBuild = runtime?.shellBuildNumber ?? 0;
	if (shellBuild > 0 && manifest.seq <= shellBuild) return true;
	const hostSha = runtime?.runningHostSha256?.trim().toLowerCase();
	if (!hostSha || !manifest.entrySha256 || manifest.entrySha256.toLowerCase() !== hostSha) return false;
	if (manifest.uiPackage) return shellBuild > 0 && manifest.uiPackage.build <= shellBuild;
	if (manifest.uiBundle) return false;
	return true;
}

export function deriveLifecycleStage(
	state: HotSlotsState,
	channel: UpdateChannel,
	restartRecommended: boolean,
	shellVersion: string,
	stagedVersion: string | null,
): UpdateLifecycleStage {
	const last = state.lastCheckResult;
	const skipped = Boolean(last && isUpdateSkipped(state, channel, last.latestVersion, last.latestSeq));
	if (!skipped && isColdUpgradeSupersedingStaged(last, shellVersion, stagedVersion)) {
		return "cold-update-available";
	}
	if (restartRecommended) return "ready";
	if (!last || skipped) return "idle";
	if (
		(last.shellUpgradeRequired || (last.updateAvailable && !last.hotUpdateAvailable)) &&
		!isColdCheckSatisfiedByShell(last, shellVersion)
	) {
		return "cold-update-available";
	}
	return last.verified && last.hotUpdateAvailable ? "available" : "idle";
}

export function isWindowsFileLockError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const err = error as { code?: unknown; cause?: unknown };
	if (typeof err.code === "string" && WINDOWS_LOCK_ERROR_CODES.has(err.code)) return true;
	if (err.cause && typeof err.cause === "object") {
		const causeCode = (err.cause as { code?: unknown }).code;
		return typeof causeCode === "string" && WINDOWS_LOCK_ERROR_CODES.has(causeCode);
	}
	return false;
}
