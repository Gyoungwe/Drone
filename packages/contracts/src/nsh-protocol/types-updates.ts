/** NSH signed hot-update and Homebrew upgrade protocol types (zero external dependencies). */

export type InstallMethod = "homebrew-cask" | "dmg-portable" | "windows-portable" | "dev";

export type UpdateChannel = "stable" | "rolling";

export type UpdateProgressStage =
	| "checking"
	| "downloading"
	| "verifying"
	| "extracting"
	| "switching"
	| "done"
	| "error";

export interface UpdateProgressEvent {
	readonly type: "update_progress";
	readonly stage: UpdateProgressStage;
	readonly percent: number;
	readonly message: string;
	readonly version?: string;
}

export interface UpdateCheckResult {
	readonly currentVersion: string;
	readonly latestVersion: string;
	readonly updateAvailable: boolean;
	readonly hotUpdateAvailable: boolean;
	readonly homebrewUpgradeAvailable: boolean;
	readonly installMethod: InstallMethod;
	readonly releaseNotes: string;
	readonly assetBytes: number | null;
	readonly verified: boolean;
	readonly reason?: string;
	readonly checkedAt: string;
	readonly channel?: UpdateChannel;
	readonly latestSeq?: number | null;
	readonly latestCommitSha?: string | null;
	readonly hasUiBundle?: boolean;
	readonly minShellVersion?: string | null;
	readonly shellUpgradeRequired?: boolean;
	readonly releaseUrl?: string | null;
	readonly downloadUrl?: string | null;
}

export interface UpdateStatusSnapshot {
	readonly currentVersion: string;
	readonly shellVersion: string;
	readonly installMethod: InstallMethod;
	readonly activeSlot: string | null;
	readonly previousSlot: string | null;
	readonly highWaterSeq: number;
	readonly homebrewAvailable: boolean;
	readonly lastCheckedAt: string | null;
	readonly lastAppliedAt: string | null;
	readonly lastResult: UpdateCheckResult | null;
	readonly restartRecommended: boolean;
	readonly channel?: UpdateChannel;
	readonly activeSeq?: number;
	readonly activeCommitSha?: string | null;
	readonly uiHotApplied?: boolean;
}

export interface HotUpdateApplyResult {
	readonly ok: boolean;
	readonly previousVersion: string;
	readonly activeVersion: string;
	readonly activeSlot: string | null;
	readonly highWaterSeq: number;
	readonly restartRecommended: boolean;
	readonly steps: readonly string[];
	readonly status: UpdateStatusSnapshot;
	readonly reason?: string;
	readonly uiApplied?: boolean;
	readonly uiSkippedReason?: string;
}

export interface AppRestartResult {
	readonly ok: boolean;
	readonly method: "macos-open" | "windows-relaunch" | "unsupported";
	readonly message: string;
	readonly reason?: string;
}

export interface HomebrewUpgradeResult {
	readonly ok: boolean;
	readonly command: readonly string[];
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
	readonly status: UpdateStatusSnapshot;
	readonly reason?: string;
	readonly installedVersion?: string;
	readonly targetVersion?: string;
	readonly releaseUrl?: string;
	readonly tapNotSynced?: boolean;
}
