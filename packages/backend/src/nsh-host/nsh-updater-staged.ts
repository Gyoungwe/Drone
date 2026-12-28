import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
	UpdateChangelogEntry,
	UpdateChannel,
	UpdateCheckResult,
	UpdatePreferences,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { compareSemver } from "./nsh-updater";
import { NSH_HOT_MANIFEST_FILENAME, type NshHotManifest } from "./nsh-updater-crypto";
import {
	readEmbeddedShellBuildNumber,
	removeStagedUiNshPackage,
	type StagedFileIdentity,
} from "./nsh-updater-nshpkg";
import type { ApplyHotUpdateUiState } from "./nsh-updater-slots";
import {
	CLEARED_OBSOLETE_SLOT,
	CLEARED_STAGED_METADATA,
	type HotSlotsState,
	isSafeSlotId,
	normalizeCheckInterval,
} from "./nsh-updater-state-io";

export {
	auditSlotTreeNoSymlinks,
	cleanupOrphanSlotDir,
	cleanupRedundantUiBackupDir,
	isSafeSlotId,
	normalizeCheckInterval,
} from "./nsh-updater-state-io";

const SLOTS_SUBDIR = "slots";
const ROLLING_SKIP_COOLDOWN_MS = 24 * 60 * 60_000;
const MAX_MANIFEST_BYTES = 1024 * 1024;

export interface RunningSlotInfo {
	readonly runningSlot: string | null;
	readonly runningVersion: string;
	readonly runningSeq: number;
	readonly runningCommitSha: string | null;
}

export interface StagedSlotInfo {
	readonly stagedSlot: string | null;
	readonly stagedVersion: string | null;
	readonly stagedSeq: number;
	readonly stagedCommitSha: string | null;
	readonly stagedAt: string | null;
	readonly stagedUiReady: boolean;
}

export function resolveUpdatePreferences(state: HotSlotsState): UpdatePreferences {
	return {
		autoDownloadUpdates: state.autoDownloadUpdates !== false,
		checkInterval: normalizeCheckInterval(state.checkInterval),
	};
}

function readSlotManifestMeta(
	slotsDir: string,
	slotId: string,
): { version: string | null; seq: number; commitSha: string | null } | null {
	if (!isSafeSlotId(slotId)) return null;
	const manifestPath = join(slotsDir, SLOTS_SUBDIR, slotId, NSH_HOT_MANIFEST_FILENAME);
	try {
		const st = lstatSync(manifestPath);
		if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_MANIFEST_BYTES) return null;
		const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
		const version = typeof parsed.version === "string" ? parsed.version.trim().replace(/^v/, "") : null;
		const seq =
			typeof parsed.seq === "number" && Number.isSafeInteger(parsed.seq) ? Math.max(0, parsed.seq) : 0;
		const commitSha = typeof parsed.commitSha === "string" ? parsed.commitSha : null;
		return { version, seq, commitSha };
	} catch {
		return null;
	}
}

export function readRunningSlotInfo(
	slotsDir: string,
	shellVersion: string,
	state: HotSlotsState,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): RunningSlotInfo {
	const rawRunning = env.DRONE_ACTIVE_HOT_SLOT?.trim() || null;
	const runningSlot = isSafeSlotId(rawRunning) ? rawRunning : null;
	if (!runningSlot) {
		return {
			runningSlot: null,
			runningVersion: shellVersion,
			runningSeq: readEmbeddedShellBuildNumber(env, platform),
			runningCommitSha: null,
		};
	}
	const manifestMeta = readSlotManifestMeta(slotsDir, runningSlot);
	if (manifestMeta?.version) {
		return {
			runningSlot,
			runningVersion: manifestMeta.version,
			runningSeq: manifestMeta.seq,
			runningCommitSha: manifestMeta.commitSha,
		};
	}
	if (state.activeSlot === runningSlot && state.activeVersion) {
		return {
			runningSlot,
			runningVersion: state.activeVersion,
			runningSeq: state.activeSeq ?? 0,
			runningCommitSha: state.activeCommitSha ?? null,
		};
	}
	return { runningSlot, runningVersion: shellVersion, runningSeq: 0, runningCommitSha: null };
}

const EMPTY_STAGED_INFO: StagedSlotInfo = {
	stagedSlot: null,
	stagedVersion: null,
	stagedSeq: 0,
	stagedCommitSha: null,
	stagedAt: null,
	stagedUiReady: false,
};

function safeCmp(left: string, right: string): -1 | 0 | 1 | null {
	try {
		return compareSemver(left, right);
	} catch {
		return null;
	}
}

export function resolveStagedSlotInfo(
	state: HotSlotsState,
	running: RunningSlotInfo,
	shellVersion?: string,
): StagedSlotInfo {
	if (!state.activeSlot || state.activeSlot === running.runningSlot || !state.activeVersion) {
		return EMPTY_STAGED_INFO;
	}
	const effectiveShell = shellVersion ?? running.runningVersion;
	const cmpShell = safeCmp(state.activeVersion, effectiveShell);
	const cmpRun = safeCmp(state.activeVersion, running.runningVersion);
	if (cmpShell === null || cmpShell < 0 || cmpRun === null || cmpRun < 0) {
		return EMPTY_STAGED_INFO;
	}
	const channel = state.channel ?? "stable";
	if (channel !== "rolling" && cmpShell === 0) return EMPTY_STAGED_INFO;
	if (cmpRun === 0 && running.runningSeq > 0 && (state.activeSeq ?? 0) <= running.runningSeq) {
		return EMPTY_STAGED_INFO;
	}
	return {
		stagedSlot: state.activeSlot,
		stagedVersion: state.activeVersion,
		stagedSeq: state.activeSeq ?? 0,
		stagedCommitSha: state.activeCommitSha ?? null,
		stagedAt: state.stagedAt ?? state.lastAppliedAt ?? null,
		stagedUiReady: state.stagedUiReady ?? state.uiHotApplied ?? false,
	};
}

/**
 * Conserves `previousSlot` so it only references a real booted slot (never an unbooted
 * superseded staging slot). Returns the orphan slot id to clean up when superseding.
 */
export function resolveNextPreviousSlot(params: {
	readonly prevState: HotSlotsState;
	readonly newSlotId: string;
	readonly runningSlot?: string | null;
	readonly isBackgroundStage?: boolean;
}): { readonly previousSlot: string | null; readonly supersededSlot: string | null } {
	const { prevState, newSlotId, isBackgroundStage } = params;
	const prevActive = prevState.activeSlot;
	if (!prevActive || prevActive === newSlotId) {
		return { previousSlot: prevState.previousSlot, supersededSlot: null };
	}
	const runningSlot = isSafeSlotId(params.runningSlot) ? params.runningSlot : null;
	const bootedSlot =
		runningSlot ?? (isSafeSlotId(prevState.lastBootedSlot) ? prevState.lastBootedSlot : null);
	if (bootedSlot !== null) {
		if (prevActive === bootedSlot) {
			return { previousSlot: bootedSlot, supersededSlot: null };
		}
		return { previousSlot: bootedSlot, supersededSlot: prevActive };
	}
	if (isBackgroundStage || prevState.stagedByBackground === true || prevState.previousSlot !== null) {
		return { previousSlot: prevState.previousSlot, supersededSlot: prevActive };
	}
	return { previousSlot: prevActive, supersededSlot: null };
}

export function isUpdateSkipped(
	state: HotSlotsState,
	channel: UpdateChannel,
	latestVersion: string,
	latestSeq: number | null | undefined,
	nowMs = Date.now(),
): boolean {
	if (channel === "rolling") {
		const skippedSeq = state.skippedSeq ?? null;
		if (skippedSeq === null || skippedSeq <= 0) return false;
		const seq = typeof latestSeq === "number" ? latestSeq : 0;
		if (seq > 0 && seq <= skippedSeq) return true;
		const skippedAtMs = state.skippedAt ? Date.parse(state.skippedAt) : Number.NaN;
		if (Number.isFinite(skippedAtMs) && nowMs - skippedAtMs < ROLLING_SKIP_COOLDOWN_MS) {
			if (!state.skippedVersion) return true;
			try {
				return compareSemver(latestVersion, state.skippedVersion) <= 0;
			} catch {
				return true;
			}
		}
		return false;
	}
	if (!state.skippedVersion) return false;
	try {
		return compareSemver(latestVersion, state.skippedVersion) <= 0;
	} catch {
		return false;
	}
}

export function reconcileCheckResultAfterApply(
	prev: UpdateCheckResult | null | undefined,
	appliedVersion: string,
	appliedSeq: number,
): UpdateCheckResult | null {
	if (!prev) return null;
	try {
		const cmp = compareSemver(appliedVersion, prev.latestVersion);
		const isCurrentOrNewer =
			cmp > 0 || (cmp === 0 && (prev.latestSeq == null || appliedSeq >= prev.latestSeq));
		return {
			...prev,
			currentVersion: appliedVersion,
			hotUpdateAvailable: isCurrentOrNewer ? false : prev.hotUpdateAvailable,
			updateAvailable: isCurrentOrNewer ? prev.homebrewUpgradeAvailable : prev.updateAvailable,
		};
	} catch {
		return prev;
	}
}

export interface BuildNextHotSlotsStateInput {
	readonly prevState: HotSlotsState;
	readonly slotId: string;
	readonly manifest: NshHotManifest;
	readonly nowIso: string;
	readonly uiState?: ApplyHotUpdateUiState;
	readonly runningSlot?: string | null;
	readonly isBackgroundStage?: boolean;
	readonly stagedNotesZh?: string | null;
	readonly stagedNotesEn?: string | null;
	readonly stagedChangelog?: readonly UpdateChangelogEntry[];
	readonly stagedNshPkg?: {
		readonly targetPath: string;
		readonly sha256: string;
		readonly stagedIdentity: StagedFileIdentity;
	} | null;
}

export function buildNextHotSlotsState(input: BuildNextHotSlotsStateInput): {
	readonly nextState: HotSlotsState;
	readonly supersededSlot: string | null;
	readonly redundantUiBackupDir: string | null;
} {
	const { prevState, slotId, manifest, nowIso, uiState } = input;
	const isRolling = manifest.channel === "rolling";
	const { previousSlot, supersededSlot } = resolveNextPreviousSlot({
		prevState,
		newSlotId: slotId,
		runningSlot: input.runningSlot,
		isBackgroundStage: input.isBackgroundStage,
	});
	const preserveBootedUiBackup = Boolean(supersededSlot && prevState.uiBackupDir);
	const nextUiBackupDir = preserveBootedUiBackup
		? (prevState.uiBackupDir ?? null)
		: uiState?.applied
			? (uiState.backupDir ?? null)
			: (prevState.uiBackupDir ?? null);
	const redundantUiBackupDir =
		preserveBootedUiBackup && uiState?.backupDir && uiState.backupDir !== prevState.uiBackupDir
			? uiState.backupDir
			: null;
	const nextState: HotSlotsState = {
		...prevState,
		schemaVersion: 1,
		channel: prevState.channel ?? "stable",
		activeVersion: manifest.version,
		activeSlot: slotId,
		activeSeq: manifest.seq,
		activeCommitSha: manifest.commitSha ?? null,
		previousSlot,
		highWaterSeq: isRolling ? prevState.highWaterSeq : Math.max(prevState.highWaterSeq, manifest.seq),
		rollingHighWaterSeq: isRolling
			? Math.max(prevState.rollingHighWaterSeq ?? 0, manifest.seq)
			: (prevState.rollingHighWaterSeq ?? 0),
		lastCheckedAt: prevState.lastCheckedAt ?? nowIso,
		lastAppliedAt: nowIso,
		lastCheckResult: reconcileCheckResultAfterApply(
			prevState.lastCheckResult,
			manifest.version,
			manifest.seq,
		),
		uiHotApplied: uiState?.applied ?? prevState.uiHotApplied ?? false,
		uiBackupDir: nextUiBackupDir,
		uiTargetDir: uiState?.applied
			? (uiState.targetDir ?? prevState.uiTargetDir ?? null)
			: (prevState.uiTargetDir ?? null),
		uiBundleSha256: uiState?.applied ? (uiState.bundleSha256 ?? null) : (prevState.uiBundleSha256 ?? null),
		stagedAt: nowIso,
		stagedUiReady: uiState?.applied ?? false,
		stagedByBackground: input.isBackgroundStage === true,
		stagedNshPkgPath: input.stagedNshPkg?.targetPath ?? null,
		stagedNshPkgSha256: input.stagedNshPkg?.sha256 ?? null,
		stagedNshPkgIdentity: input.stagedNshPkg?.stagedIdentity ?? null,
		...(input.stagedNotesZh !== undefined ? { stagedNotesZh: input.stagedNotesZh } : {}),
		...(input.stagedNotesEn !== undefined ? { stagedNotesEn: input.stagedNotesEn } : {}),
		...(input.stagedChangelog !== undefined ? { stagedChangelog: input.stagedChangelog } : {}),
	};
	return { nextState, supersededSlot, redundantUiBackupDir };
}

function isActiveSlotObsoleteForColdShell(
	state: HotSlotsState,
	shellVersion: string | undefined,
	shellBuild: number,
): boolean {
	if (!state.activeSlot) return false;
	if (!state.activeVersion) return true;
	if (!shellVersion) return false;
	const cmp = safeCmp(state.activeVersion, shellVersion);
	if (cmp === null || cmp < 0) return true;
	const channel = state.channel ?? "stable";
	if (channel !== "rolling" && cmp === 0) return true;
	return channel === "rolling" && cmp === 0 && shellBuild > 0 && (state.activeSeq ?? 0) <= shellBuild;
}

export function syncBootedSlotState(
	state: HotSlotsState,
	env: NodeJS.ProcessEnv,
	shellVersion?: string,
	platform: NodeJS.Platform = process.platform,
): { readonly state: HotSlotsState; readonly changed: boolean } {
	const rawRunning = env.DRONE_ACTIVE_HOT_SLOT?.trim() || null;
	const runningSlot = isSafeSlotId(rawRunning) ? rawRunning : null;
	if (!runningSlot) {
		const shellBuild = readEmbeddedShellBuildNumber(env, platform);
		const nextRollingHighWater = Math.max(state.rollingHighWaterSeq ?? 0, shellBuild);
		const obsolete = isActiveSlotObsoleteForColdShell(state, shellVersion, shellBuild);
		if (obsolete) {
			if (state.stagedNshPkgPath && state.stagedNshPkgSha256 && state.stagedNshPkgIdentity) {
				removeStagedUiNshPackage(
					state.stagedNshPkgPath,
					state.stagedNshPkgSha256,
					state.stagedNshPkgIdentity,
				);
			}
			return {
				changed: true,
				state: { ...state, ...CLEARED_OBSOLETE_SLOT, rollingHighWaterSeq: nextRollingHighWater },
			};
		}
		if (nextRollingHighWater > (state.rollingHighWaterSeq ?? 0)) {
			return { changed: true, state: { ...state, rollingHighWaterSeq: nextRollingHighWater } };
		}
		return { state, changed: false };
	}
	if (state.lastBootedSlot === runningSlot && state.activeSlot !== runningSlot) {
		return { state, changed: false };
	}
	if (state.activeSlot === runningSlot) {
		if (
			state.lastBootedSlot === runningSlot &&
			state.stagedAt == null &&
			state.stagedNotesZh == null &&
			state.stagedNotesEn == null &&
			!state.stagedByBackground
		) {
			return { state, changed: false };
		}
		return {
			changed: true,
			state: {
				...state,
				lastBootedSlot: runningSlot,
				...CLEARED_STAGED_METADATA,
			},
		};
	}
	return { changed: true, state: { ...state, lastBootedSlot: runningSlot } };
}
