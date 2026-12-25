import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import type {
	UpdateChangelogEntry,
	UpdateChannel,
	UpdateCheckInterval,
	UpdateCheckResult,
	UpdatePreferences,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { compareSemver } from "./nsh-updater";
import { NSH_HOT_MANIFEST_FILENAME, type NshHotManifest } from "./nsh-updater-crypto";
import type { ApplyHotUpdateUiState, HotSlotsState } from "./nsh-updater-slots";

const SAFE_SLOT_RE = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;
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

export function isSafeSlotId(slotId: string | null | undefined): slotId is string {
	return typeof slotId === "string" && SAFE_SLOT_RE.test(slotId) && !slotId.includes("..");
}

export function auditSlotTreeNoSymlinks(dir: string): void {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		const st = lstatSync(full);
		if (st.isSymbolicLink()) throw new Error(`Symlink forbidden in slot: ${entry}`);
		if (st.isDirectory()) auditSlotTreeNoSymlinks(full);
		else if (!st.isFile()) throw new Error(`Non-regular file forbidden in slot: ${entry}`);
	}
}

export function normalizeCheckInterval(raw: unknown): UpdateCheckInterval {
	if (raw === "auto" || raw === "hours" || raw === "daily" || raw === "manual") return raw;
	return "auto";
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
): RunningSlotInfo {
	const rawRunning = env.DRONE_ACTIVE_HOT_SLOT?.trim() || null;
	const runningSlot = isSafeSlotId(rawRunning) ? rawRunning : null;
	if (!runningSlot) {
		return { runningSlot: null, runningVersion: shellVersion, runningSeq: 0, runningCommitSha: null };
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

export function resolveStagedSlotInfo(state: HotSlotsState, running: RunningSlotInfo): StagedSlotInfo {
	if (!state.activeSlot || state.activeSlot === running.runningSlot) {
		return {
			stagedSlot: null,
			stagedVersion: null,
			stagedSeq: 0,
			stagedCommitSha: null,
			stagedAt: null,
			stagedUiReady: false,
		};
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
		return {
			previousSlot: prevState.previousSlot ?? bootedSlot,
			supersededSlot: prevActive,
		};
	}
	if (isBackgroundStage) {
		return { previousSlot: prevState.previousSlot, supersededSlot: prevActive };
	}
	if (prevState.previousSlot !== null) {
		return { previousSlot: prevState.previousSlot, supersededSlot: prevActive };
	}
	return { previousSlot: prevActive, supersededSlot: null };
}

/**
 * Best-effort removal of an unbooted orphan slot directory after supersede commit.
 * Never removes any slot present in `protectedSlots` (`runningSlot`, `activeSlot`, `previousSlot`).
 */
export function cleanupOrphanSlotDir(
	slotsDir: string,
	orphanSlotId: string | null | undefined,
	protectedSlots: ReadonlyArray<string | null | undefined>,
): boolean {
	if (!isSafeSlotId(orphanSlotId)) return false;
	const protectedSet = new Set(
		protectedSlots.filter((s): s is string => typeof s === "string" && s.length > 0),
	);
	if (protectedSet.has(orphanSlotId)) return false;
	try {
		const slotsRoot = join(slotsDir, SLOTS_SUBDIR);
		if (!existsSync(slotsRoot)) return false;
		const rootStat = lstatSync(slotsRoot);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
		const realRoot = realpathSync(slotsRoot);
		const target = join(realRoot, orphanSlotId);
		if (!target.startsWith(`${realRoot}${sep}`)) return false;
		const targetStat = lstatSync(target, { throwIfNoEntry: false });
		if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isDirectory()) return false;
		rmSync(target, { recursive: true, force: true });
		return true;
	} catch {
		return false;
	}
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
}

export function buildNextHotSlotsState(input: BuildNextHotSlotsStateInput): {
	readonly nextState: HotSlotsState;
	readonly supersededSlot: string | null;
} {
	const { prevState, slotId, manifest, nowIso, uiState } = input;
	const isRolling = manifest.channel === "rolling";
	const { previousSlot, supersededSlot } = resolveNextPreviousSlot({
		prevState,
		newSlotId: slotId,
		runningSlot: input.runningSlot,
		isBackgroundStage: input.isBackgroundStage,
	});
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
		uiBackupDir: uiState?.applied ? (uiState.backupDir ?? null) : (prevState.uiBackupDir ?? null),
		uiTargetDir: uiState?.applied ? (uiState.targetDir ?? null) : (prevState.uiTargetDir ?? null),
		uiBundleSha256: uiState?.applied ? (uiState.bundleSha256 ?? null) : (prevState.uiBundleSha256 ?? null),
		stagedAt: nowIso,
		stagedUiReady: uiState?.applied ?? false,
		...(input.stagedNotesZh !== undefined ? { stagedNotesZh: input.stagedNotesZh } : {}),
		...(input.stagedNotesEn !== undefined ? { stagedNotesEn: input.stagedNotesEn } : {}),
		...(input.stagedChangelog !== undefined ? { stagedChangelog: input.stagedChangelog } : {}),
	};
	return { nextState, supersededSlot };
}

export function syncBootedSlotState(
	state: HotSlotsState,
	env: NodeJS.ProcessEnv,
): { readonly state: HotSlotsState; readonly changed: boolean } {
	const rawRunning = env.DRONE_ACTIVE_HOT_SLOT?.trim() || null;
	const runningSlot = isSafeSlotId(rawRunning) ? rawRunning : null;
	if (!runningSlot) return { state, changed: false };
	if (state.lastBootedSlot === runningSlot && state.activeSlot !== runningSlot) {
		return { state, changed: false };
	}
	if (state.activeSlot === runningSlot) {
		if (
			state.lastBootedSlot === runningSlot &&
			state.stagedAt == null &&
			state.stagedNotesZh == null &&
			state.stagedNotesEn == null
		) {
			return { state, changed: false };
		}
		return {
			changed: true,
			state: {
				...state,
				lastBootedSlot: runningSlot,
				stagedAt: null,
				stagedUiReady: false,
				stagedNotesZh: null,
				stagedNotesEn: null,
				stagedChangelog: undefined,
			},
		};
	}
	return { changed: true, state: { ...state, lastBootedSlot: runningSlot } };
}
