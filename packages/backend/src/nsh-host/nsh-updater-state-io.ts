import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type {
	UpdateChangelogEntry,
	UpdateChannel,
	UpdateCheckInterval,
	UpdateCheckResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { atomicWriteFileSync } from "../atomic-write";
import { droneDir } from "../storage/drone-dir";
import { compareSemver } from "./nsh-updater";
import {
	removeStagedUiNshPackage,
	resolveNshPkgNextPath,
	type StagedFileIdentity,
} from "./nsh-updater-nshpkg";

const STATE_FILENAME = "state.json";

export interface HotSlotsState {
	readonly schemaVersion: 1;
	readonly channel?: UpdateChannel;
	readonly activeVersion: string | null;
	readonly activeSlot: string | null;
	readonly activeSeq?: number;
	readonly activeCommitSha?: string | null;
	readonly previousSlot: string | null;
	readonly highWaterSeq: number;
	readonly rollingHighWaterSeq?: number;
	readonly lastCheckedAt: string | null;
	readonly lastAppliedAt: string | null;
	readonly lastCheckResult?: UpdateCheckResult | null;
	readonly uiHotApplied?: boolean;
	readonly uiBackupDir?: string | null;
	readonly uiTargetDir?: string | null;
	readonly uiBundleSha256?: string | null;
	readonly autoDownloadUpdates?: boolean;
	readonly checkInterval?: UpdateCheckInterval;
	readonly skippedVersion?: string | null;
	readonly skippedSeq?: number | null;
	readonly skippedAt?: string | null;
	readonly stagedAt?: string | null;
	readonly stagedUiReady?: boolean;
	readonly stagedByBackground?: boolean;
	readonly stagedNotesZh?: string | null;
	readonly stagedNotesEn?: string | null;
	readonly stagedChangelog?: readonly UpdateChangelogEntry[];
	readonly stagedNshPkgPath?: string | null;
	readonly stagedNshPkgSha256?: string | null;
	readonly stagedNshPkgIdentity?: StagedFileIdentity | null;
	readonly lastBootedSlot?: string | null;
}

export const CLEARED_STAGED_METADATA: Partial<HotSlotsState> = {
	stagedAt: null,
	stagedUiReady: false,
	stagedByBackground: false,
	stagedNotesZh: null,
	stagedNotesEn: null,
	stagedChangelog: undefined,
	stagedNshPkgPath: null,
	stagedNshPkgSha256: null,
	stagedNshPkgIdentity: null,
};

export const CLEARED_OBSOLETE_SLOT: Partial<HotSlotsState> = {
	activeSlot: null,
	activeVersion: null,
	activeSeq: 0,
	activeCommitSha: null,
	previousSlot: null,
	lastBootedSlot: null,
	...CLEARED_STAGED_METADATA,
};

function safeCmpVersion(left: string, right: string): -1 | 0 | 1 | null {
	try {
		return compareSemver(left, right);
	} catch {
		return null;
	}
}

export function removeStateStagedNshPackage(
	state: HotSlotsState,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): void {
	if (!state.stagedNshPkgPath || !state.stagedNshPkgSha256 || !state.stagedNshPkgIdentity) return;
	removeStagedUiNshPackage(state.stagedNshPkgPath, state.stagedNshPkgSha256, state.stagedNshPkgIdentity, {
		platform,
		allowedNextPath: resolveNshPkgNextPath(env, platform),
		forbiddenUiDir: env.DRONE_NSH_UI_DIR,
	});
}

export function isActiveSlotObsoleteForColdShell(
	state: HotSlotsState,
	shellVersion: string | undefined,
	shellBuild: number,
): boolean {
	if (!state.activeSlot) return false;
	if (!state.activeVersion) return true;
	if (!shellVersion) return false;
	const cmp = safeCmpVersion(state.activeVersion, shellVersion);
	if (cmp === null || cmp < 0) return true;
	const channel = state.channel ?? "stable";
	if (channel !== "rolling" && cmp === 0) return true;
	return channel === "rolling" && cmp === 0 && shellBuild > 0 && (state.activeSeq ?? 0) <= shellBuild;
}

export function reconcileColdBootLastCheck(
	last: UpdateCheckResult | null | undefined,
	shellVersion: string | undefined,
	shellBuild: number,
): UpdateCheckResult | null | undefined {
	if (!last || !shellVersion) return last;
	if (!last.shellUpgradeRequired && !last.homebrewUpgradeAvailable && !last.updateAvailable) return last;
	const cmpLatest = safeCmpVersion(shellVersion, last.latestVersion);
	const cmpMin = last.minShellVersion ? safeCmpVersion(shellVersion, last.minShellVersion) : 0;
	if (cmpLatest === null || cmpLatest < 0 || cmpMin === null || cmpMin < 0) return last;
	if (
		last.hotUpdateAvailable &&
		cmpLatest === 0 &&
		(shellBuild === 0 || (last.latestSeq ?? 0) > shellBuild)
	) {
		return last;
	}
	return {
		...last,
		currentVersion: shellVersion,
		shellUpgradeRequired: false,
		homebrewUpgradeAvailable: false,
		hotUpdateAvailable: false,
		updateAvailable: false,
	};
}

export function normalizeCheckInterval(raw: unknown): UpdateCheckInterval {
	if (raw === "auto" || raw === "hours" || raw === "daily" || raw === "manual") return raw;
	return "auto";
}

export function defaultHotSlotsState(overrides?: Partial<HotSlotsState>): HotSlotsState {
	return {
		schemaVersion: 1,
		channel: "stable",
		activeVersion: null,
		activeSlot: null,
		activeSeq: 0,
		activeCommitSha: null,
		previousSlot: null,
		highWaterSeq: 0,
		rollingHighWaterSeq: 0,
		lastCheckedAt: null,
		lastAppliedAt: null,
		lastCheckResult: null,
		uiHotApplied: false,
		uiBackupDir: null,
		uiTargetDir: null,
		uiBundleSha256: null,
		...overrides,
	};
}

export const resolveHotSlotsDir = (agentDir: string, env: NodeJS.ProcessEnv = process.env): string => {
	const override = env.DRONE_UPDATE_STATE_DIR?.trim();
	return override && isAbsolute(override) && !override.includes("\0")
		? resolve(override)
		: join(droneDir(agentDir), "nsh", "hot-slots");
};

const parseChannel = (raw: unknown): UpdateChannel => (raw === "rolling" ? "rolling" : "stable");
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
const safeSeq = (v: unknown): number =>
	typeof v === "number" && Number.isSafeInteger(v) ? Math.max(0, v) : 0;

function parseStagedIdentity(raw: unknown): StagedFileIdentity | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.dev === "number" && typeof rec.ino === "number") {
		return { dev: rec.dev, ino: rec.ino };
	}
	return null;
}

function quarantineCorruptStateFile(slotsDir: string, filePath: string): void {
	try {
		const st = lstatSync(filePath, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isFile()) return;
		renameSync(filePath, join(slotsDir, `${STATE_FILENAME}.corrupt-${Date.now()}`));
	} catch {
		// Best-effort quarantine only; never throw on state read.
	}
}

export function readHotSlotsStateWithStatus(slotsDir: string): {
	readonly state: HotSlotsState;
	readonly corrupt: boolean;
} {
	const filePath = join(slotsDir, STATE_FILENAME);
	if (!existsSync(filePath)) return { state: defaultHotSlotsState(), corrupt: false };
	try {
		const st = lstatSync(filePath);
		if (st.isSymbolicLink() || !st.isFile()) return { state: defaultHotSlotsState(), corrupt: false };
		const p = JSON.parse(readFileSync(filePath, "utf8")) as Partial<HotSlotsState>;
		if (!p || typeof p !== "object" || Array.isArray(p)) {
			quarantineCorruptStateFile(slotsDir, filePath);
			return { state: defaultHotSlotsState({ autoDownloadUpdates: false }), corrupt: true };
		}
		return {
			corrupt: false,
			state: {
				schemaVersion: 1,
				channel: parseChannel(p.channel),
				activeVersion: strOrNull(p.activeVersion),
				activeSlot: strOrNull(p.activeSlot),
				activeSeq: safeSeq(p.activeSeq),
				activeCommitSha: strOrNull(p.activeCommitSha),
				previousSlot: strOrNull(p.previousSlot),
				highWaterSeq: safeSeq(p.highWaterSeq),
				rollingHighWaterSeq: safeSeq(p.rollingHighWaterSeq),
				lastCheckedAt: strOrNull(p.lastCheckedAt),
				lastAppliedAt: strOrNull(p.lastAppliedAt),
				lastCheckResult: p.lastCheckResult ?? null,
				uiHotApplied: p.uiHotApplied === true,
				uiBackupDir: strOrNull(p.uiBackupDir),
				uiTargetDir: strOrNull(p.uiTargetDir),
				uiBundleSha256: strOrNull(p.uiBundleSha256),
				autoDownloadUpdates: p.autoDownloadUpdates !== false,
				checkInterval: normalizeCheckInterval(p.checkInterval),
				skippedVersion: strOrNull(p.skippedVersion),
				skippedSeq: p.skippedSeq == null ? null : safeSeq(p.skippedSeq),
				skippedAt: strOrNull(p.skippedAt),
				stagedAt: strOrNull(p.stagedAt),
				stagedUiReady: p.stagedUiReady === true,
				stagedByBackground: p.stagedByBackground === true,
				stagedNotesZh: strOrNull(p.stagedNotesZh),
				stagedNotesEn: strOrNull(p.stagedNotesEn),
				...(Array.isArray(p.stagedChangelog) ? { stagedChangelog: p.stagedChangelog } : {}),
				stagedNshPkgPath: strOrNull(p.stagedNshPkgPath),
				stagedNshPkgSha256: strOrNull(p.stagedNshPkgSha256),
				stagedNshPkgIdentity: parseStagedIdentity(p.stagedNshPkgIdentity),
				lastBootedSlot: strOrNull(p.lastBootedSlot),
			},
		};
	} catch {
		quarantineCorruptStateFile(slotsDir, filePath);
		return { state: defaultHotSlotsState({ autoDownloadUpdates: false }), corrupt: true };
	}
}

export function readHotSlotsState(slotsDir: string): HotSlotsState {
	return readHotSlotsStateWithStatus(slotsDir).state;
}

export function writeHotSlotsStateAtomic(slotsDir: string, state: HotSlotsState): void {
	atomicWriteFileSync(join(slotsDir, STATE_FILENAME), `${JSON.stringify(state, null, 2)}\n`, {
		mode: 0o600,
		dirMode: 0o700,
	});
}

const SAFE_SLOT_RE = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;
const SLOTS_SUBDIR = "slots";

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

export function cleanupRedundantUiBackupDir(
	slotsDir: string,
	redundantBackupDir: string | null | undefined,
	preservedBackupDir: string | null | undefined,
): boolean {
	if (!redundantBackupDir || redundantBackupDir === preservedBackupDir) return false;
	try {
		const backupRoot = join(slotsDir, "ui-backup");
		if (!existsSync(backupRoot)) return false;
		const rootStat = lstatSync(backupRoot);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
		const realRoot = realpathSync(backupRoot);
		const target = realpathSync(redundantBackupDir);
		if (!target.startsWith(`${realRoot}${sep}`)) return false;
		const targetStat = lstatSync(redundantBackupDir, { throwIfNoEntry: false });
		if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isDirectory()) return false;
		rmSync(redundantBackupDir, { recursive: true, force: true });
		return true;
	} catch {
		return false;
	}
}
