/** NSH signed hot-update and Homebrew upgrade protocol types (zero external dependencies). */

export type InstallMethod = "homebrew-cask" | "dmg-portable" | "windows-portable" | "dev";

export type UpdateChannel = "stable" | "rolling";

export type UpdateCheckInterval = "auto" | "hours" | "daily" | "manual";

export type UpdateLifecycleStage =
	| "idle"
	| "checking"
	| "available"
	| "downloading"
	| "ready"
	| "cold-update-available"
	| "restarting"
	| "error";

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

export interface UpdatePreferences {
	readonly autoDownloadUpdates: boolean;
	readonly checkInterval: UpdateCheckInterval;
}

export interface UpdatePreferencesPatch {
	readonly autoDownloadUpdates?: boolean;
	readonly checkInterval?: UpdateCheckInterval;
}

export interface UpdateSkipInput {
	readonly version?: string | null;
	readonly seq?: number | null;
	readonly clear?: boolean;
}

export interface UpdateChangelogEntry {
	readonly version: string;
	readonly seq?: number;
	readonly commitSha?: string;
	readonly publishedAt: string;
	readonly notesZh: string;
	readonly notesEn: string;
	readonly isRolling?: boolean;
}

export interface InterruptedRestartSession {
	readonly sessionId: string;
	readonly title?: string;
	readonly workspaceLabel?: string;
	readonly runStartedAt?: number;
	readonly activeRunId?: string;
	readonly streaming: boolean;
	readonly compacting: boolean;
}

export interface InterruptedOnRestartSnapshot {
	readonly schemaVersion: 1;
	readonly capturedAt: string;
	readonly reason: "update-restart" | "shutdown";
	readonly targetVersion?: string | null;
	readonly sessions: readonly InterruptedRestartSession[];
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
	readonly notesZh?: string;
	readonly notesEn?: string;
	readonly changelogMarkdown?: string;
	readonly changelogEntries?: readonly UpdateChangelogEntry[];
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
	readonly stage?: UpdateLifecycleStage;
	readonly runningVersion?: string;
	readonly runningSlot?: string | null;
	readonly runningSeq?: number;
	readonly runningCommitSha?: string | null;
	readonly stagedVersion?: string | null;
	readonly stagedSlot?: string | null;
	readonly stagedSeq?: number;
	readonly stagedCommitSha?: string | null;
	readonly stagedAt?: string | null;
	readonly stagedUiReady?: boolean;
	readonly notesZh?: string;
	readonly notesEn?: string;
	readonly changelogMarkdown?: string;
	readonly changelogEntries?: readonly UpdateChangelogEntry[];
	readonly preferences?: UpdatePreferences;
	readonly skippedVersion?: string | null;
	readonly skippedSeq?: number | null;
	readonly activeSessionsCount?: number;
	readonly superseded?: boolean;
}

export interface UpdateStateChangedEvent {
	readonly type: "update_state_changed";
	readonly stage: UpdateLifecycleStage;
	readonly channel: UpdateChannel;
	readonly isRolling: boolean;
	readonly version: string;
	readonly seq: number;
	readonly runningVersion: string;
	readonly runningSeq: number;
	readonly notesZh: string;
	readonly notesEn: string;
	readonly changelogMarkdown: string;
	readonly changelogCount: number;
	readonly activeSessionsCount: number;
	readonly notify: boolean;
	readonly superseded?: boolean;
	readonly snapshot: UpdateStatusSnapshot;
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

export interface NshUpdatesRpcMethods {
	"updates.status": () => Promise<UpdateStatusSnapshot>;
	"updates.check": () => Promise<UpdateCheckResult>;
	"updates.applyHotUpdate": () => Promise<HotUpdateApplyResult>;
	"updates.upgradeHomebrew": () => Promise<HomebrewUpgradeResult>;
	"updates.setChannel": (channel: UpdateChannel) => Promise<UpdateStatusSnapshot>;
	"updates.setPreferences": (patch: UpdatePreferencesPatch) => Promise<UpdateStatusSnapshot>;
	"updates.skipVersion": (input?: UpdateSkipInput) => Promise<UpdateStatusSnapshot>;
	"updates.getInterruptedOnRestart": () => Promise<InterruptedOnRestartSnapshot | null>;
	"updates.clearInterruptedOnRestart": () => Promise<{ readonly cleared: boolean }>;
	"updates.restartApp": () => Promise<AppRestartResult>;
}
