import { compareSemver } from "../nsh-updater";

export const UI_DOWNLOAD_TIMEOUT_MS = 60_000;
export const CORE_DOWNLOAD_TIMEOUT_MS = 120_000;

export const TRUSTED_RELEASES_LATEST_URL = "https://github.com/Gyoungwe/Drone/releases/latest";
const TRUSTED_RELEASES_TAG_BASE = "https://github.com/Gyoungwe/Drone/releases/tag";
const TRUSTED_RELEASES_DOWNLOAD_BASE = "https://github.com/Gyoungwe/Drone/releases/download";
const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const WINDOWS_LOCK_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export interface TrustedReleaseUrls {
	readonly releaseUrl: string;
	readonly downloadUrl: string;
}

export function buildTrustedReleaseUrls(
	latestVersion: string,
	platform: NodeJS.Platform,
): TrustedReleaseUrls {
	const clean = latestVersion.trim().replace(/^v/, "");
	if (!STRICT_SEMVER_RE.test(clean)) {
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
	readonly latestVersion: string;
	readonly minShellVersion: string | null;
	readonly verified: boolean;
	readonly hotUpdateAvailable: boolean;
}

export function computeShellUpgradeState(input: ShellUpgradePolicyInput): {
	readonly shellIncompatible: boolean;
	readonly shellUpgradeRequired: boolean;
} {
	const shellIncompatible =
		input.minShellVersion !== null && compareSemver(input.shellVersion, input.minShellVersion) < 0;
	let newerThanShell = false;
	try {
		newerThanShell = compareSemver(input.latestVersion, input.shellVersion) > 0;
	} catch {
		newerThanShell = false;
	}
	const shellUpgradeRequired =
		shellIncompatible || (input.verified && newerThanShell && !input.hotUpdateAvailable);
	return { shellIncompatible, shellUpgradeRequired };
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
