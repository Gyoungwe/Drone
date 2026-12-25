import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import type { UpdateChangelogEntry } from "@gyoungwe/drone-contracts/nsh-protocol";
import { lstatSyncOrNull as lstatOrNull } from "../fs-helpers";
import {
	NSH_HOT_MANIFEST_FILENAME,
	NSH_HOT_MANIFEST_SIG_FILENAME,
	type NshHotManifest,
	verifyTarballBuffer,
} from "./nsh-updater-crypto";
import { removeStagedUiNshPackage, type StagedFileIdentity } from "./nsh-updater-nshpkg";
import { runSlotSelfCheck, type SlotSelfCheckFn } from "./nsh-updater-self-check";
import {
	auditSlotTreeNoSymlinks,
	buildNextHotSlotsState,
	cleanupOrphanSlotDir,
	cleanupRedundantUiBackupDir,
	isSafeSlotId,
} from "./nsh-updater-staged";
import { type HotSlotsState, readHotSlotsState, writeHotSlotsStateAtomic } from "./nsh-updater-state-io";
import { extractHotTarGzSafe } from "./nsh-updater-tar";
import { resolveWritableUiTargetDir, restoreUiFromBackup } from "./nsh-updater-ui";

export {
	defaultHotSlotsState,
	type HotSlotsState,
	readHotSlotsState,
	readHotSlotsStateWithStatus,
	resolveHotSlotsDir,
	writeHotSlotsStateAtomic,
} from "./nsh-updater-state-io";
export { extractHotTarGzSafe, type SafeTarExtractResult } from "./nsh-updater-tar";

const SLOTS_SUBDIR = "slots";
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
const safeSeq = (v: unknown): number =>
	typeof v === "number" && Number.isSafeInteger(v) ? Math.max(0, v) : 0;

export interface ApplyHotUpdateUiState {
	readonly applied: boolean;
	readonly backupDir?: string | null;
	readonly targetDir?: string | null;
	readonly bundleSha256?: string | null;
}

export interface ApplyHotUpdateSlotParams {
	readonly slotsDir: string;
	readonly slotId: string;
	readonly manifest: NshHotManifest;
	readonly rawManifestBytes: Uint8Array;
	readonly sigBase64: string;
	readonly tarballBytes: Uint8Array;
	readonly nowIso?: string;
	readonly uiState?: ApplyHotUpdateUiState;
	readonly selfCheck?: SlotSelfCheckFn;
	readonly cleanupBackup?: (backupDir: string) => void;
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

export type ApplyHotUpdateSlotResult =
	| {
			readonly ok: true;
			readonly slotDir: string;
			readonly state: HotSlotsState;
			readonly fileCount: number;
			readonly superseded?: boolean;
			readonly supersededSlot?: string | null;
	  }
	| { readonly ok: false; readonly reason: string; readonly rolledBack: boolean };

function resolveSafeSlotPaths(slotsDir: string, slotId: string) {
	try {
		const slotsRoot = join(slotsDir, SLOTS_SUBDIR);
		mkdirSync(slotsRoot, { recursive: true, mode: 0o700 });
		const rootStat = lstatSync(slotsRoot);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			return { ok: false as const, reason: "Hot-update slots directory must be a non-symlink directory" };
		}
		const realSlotsRoot = realpathSync(slotsRoot);
		const finalSlotDir = join(realSlotsRoot, slotId);
		if (!finalSlotDir.startsWith(`${realSlotsRoot}${sep}`)) {
			return { ok: false as const, reason: "Hot-update slot directory escapes slots root" };
		}
		const rand = randomBytes(4).toString("hex");
		return {
			ok: true as const,
			finalSlotDir,
			stagingDir: join(realSlotsRoot, `.staging-${slotId}-${rand}`),
			backupDir: join(realSlotsRoot, `.backup-${slotId}-${rand}`),
		};
	} catch (error) {
		return { ok: false as const, reason: error instanceof Error ? error.message : String(error) };
	}
}

function rollbackFailedSlotSwap(
	stagingDir: string,
	finalSlotDir: string,
	backupDir: string,
	movedExistingToBackup: boolean,
	movedStagingToFinal: boolean,
): boolean {
	try {
		rmSync(stagingDir, { recursive: true, force: true });
	} catch {
		// Best-effort staging cleanup.
	}
	try {
		if (movedExistingToBackup && existsSync(backupDir)) {
			rmSync(finalSlotDir, { recursive: true, force: true });
			renameSync(backupDir, finalSlotDir);
			return true;
		}
		if (movedStagingToFinal) rmSync(finalSlotDir, { recursive: true, force: true });
		return movedStagingToFinal;
	} catch {
		return false;
	}
}

function unpackAndVerifyStagingDir(params: ApplyHotUpdateSlotParams, stagingDir: string): number {
	const extracted = extractHotTarGzSafe(params.tarballBytes, stagingDir);
	if (extracted.files.length === 0) throw new Error("Hot update archive is empty");
	writeFileSync(join(stagingDir, NSH_HOT_MANIFEST_FILENAME), params.rawManifestBytes, { mode: 0o600 });
	writeFileSync(join(stagingDir, NSH_HOT_MANIFEST_SIG_FILENAME), `${params.sigBase64.trim()}\n`, {
		mode: 0o600,
	});
	auditSlotTreeNoSymlinks(stagingDir);
	chmodSync(stagingDir, 0o700);
	return extracted.files.length;
}

function cleanupPostCommitDirs(
	params: ApplyHotUpdateSlotParams,
	nextState: HotSlotsState,
	backupDir: string,
	movedExistingToBackup: boolean,
	supersededSlot: string | null,
	redundantUiBackupDir: string | null,
): void {
	if (movedExistingToBackup) {
		try {
			(params.cleanupBackup ?? ((d) => rmSync(d, { recursive: true, force: true })))(backupDir);
		} catch {
			// Best-effort post-commit backup cleanup only.
		}
	}
	if (supersededSlot) {
		cleanupOrphanSlotDir(params.slotsDir, supersededSlot, [
			params.runningSlot,
			nextState.activeSlot,
			nextState.previousSlot,
			nextState.lastBootedSlot,
		]);
	}
	if (redundantUiBackupDir) {
		cleanupRedundantUiBackupDir(params.slotsDir, redundantUiBackupDir, nextState.uiBackupDir);
	}
}

function commitNextSlotState(params: ApplyHotUpdateSlotParams, prevState: HotSlotsState) {
	const result = buildNextHotSlotsState({
		prevState,
		slotId: params.slotId,
		manifest: params.manifest,
		nowIso: params.nowIso ?? new Date().toISOString(),
		uiState: params.uiState,
		runningSlot: params.runningSlot,
		isBackgroundStage: params.isBackgroundStage,
		stagedNotesZh: params.stagedNotesZh,
		stagedNotesEn: params.stagedNotesEn,
		stagedChangelog: params.stagedChangelog,
		stagedNshPkg: params.stagedNshPkg,
	});
	writeHotSlotsStateAtomic(params.slotsDir, result.nextState);
	return result;
}

/**
 * Atomically unpacks a verified hot-update tarball into an isolated A/B slot and flips
 * `state.json`. Rolls back cleanly if any step fails.
 */
export function applyHotUpdateToSlot(params: ApplyHotUpdateSlotParams): ApplyHotUpdateSlotResult {
	if (!isSafeSlotId(params.slotId)) {
		return { ok: false, reason: "Invalid hot-update slot id", rolledBack: false };
	}
	const tarCheck = verifyTarballBuffer(params.tarballBytes, params.manifest.bundle);
	if (!tarCheck.ok) return { ok: false, reason: tarCheck.reason, rolledBack: false };

	const prevState = readHotSlotsState(params.slotsDir);
	const paths = resolveSafeSlotPaths(params.slotsDir, params.slotId);
	if (!paths.ok) return { ok: false, reason: paths.reason, rolledBack: false };
	const { finalSlotDir, stagingDir, backupDir } = paths;
	let movedExistingToBackup = false;
	let movedStagingToFinal = false;
	let stateCommitted = false;

	try {
		const fileCount = unpackAndVerifyStagingDir(params, stagingDir);
		const existingFinalStat = lstatOrNull(finalSlotDir);
		if (existingFinalStat) {
			if (existingFinalStat.isSymbolicLink() || !existingFinalStat.isDirectory()) {
				throw new Error("Existing hot-update slot path must be a non-symlink directory");
			}
			renameSync(finalSlotDir, backupDir);
			movedExistingToBackup = true;
		}
		renameSync(stagingDir, finalSlotDir);
		movedStagingToFinal = true;
		const checkResult = (params.selfCheck ?? runSlotSelfCheck)(finalSlotDir, params.manifest);
		if (!checkResult.ok) throw new Error(checkResult.reason);
		const { nextState, supersededSlot, redundantUiBackupDir } = commitNextSlotState(params, prevState);
		stateCommitted = true;
		cleanupPostCommitDirs(
			params,
			nextState,
			backupDir,
			movedExistingToBackup,
			supersededSlot,
			redundantUiBackupDir,
		);
		return {
			ok: true,
			slotDir: finalSlotDir,
			state: nextState,
			fileCount,
			...(supersededSlot ? { superseded: true, supersededSlot } : {}),
		};
	} catch (error) {
		const rolledBack = stateCommitted
			? false
			: rollbackFailedSlotSwap(
					stagingDir,
					finalSlotDir,
					backupDir,
					movedExistingToBackup,
					movedStagingToFinal,
				);
		return { ok: false, reason: error instanceof Error ? error.message : String(error), rolledBack };
	}
}

function readSlotRollbackMeta(targetDir: string) {
	const manifestPath = join(targetDir, NSH_HOT_MANIFEST_FILENAME);
	if (!existsSync(manifestPath)) return { version: null, seq: 0, commitSha: null };
	try {
		const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
		return {
			version: strOrNull(parsed.version),
			seq: safeSeq(parsed.seq),
			commitSha: strOrNull(parsed.commitSha),
		};
	} catch {
		return { version: null, seq: 0, commitSha: null };
	}
}

function restoreUiOnRollback(slotsDir: string, current: HotSlotsState, env?: NodeJS.ProcessEnv) {
	let uiHotApplied = current.uiHotApplied ?? false;
	let uiBackupDir = current.uiBackupDir ?? null;
	let uiBundleSha256 = current.uiBundleSha256 ?? null;
	if (current.stagedNshPkgPath && current.stagedNshPkgSha256 && current.stagedNshPkgIdentity) {
		removeStagedUiNshPackage(
			current.stagedNshPkgPath,
			current.stagedNshPkgSha256,
			current.stagedNshPkgIdentity,
		);
		uiHotApplied = false;
		uiBundleSha256 = null;
	}
	if (current.uiBackupDir && current.uiTargetDir) {
		const expectedTarget = env ? resolveWritableUiTargetDir(env) : null;
		const restored =
			expectedTarget && !expectedTarget.ok
				? { ok: false as const, reason: expectedTarget.reason }
				: restoreUiFromBackup(current.uiBackupDir, current.uiTargetDir, {
						allowedBackupRoot: join(slotsDir, "ui-backup"),
						...(expectedTarget?.ok ? { expectedTargetDir: expectedTarget.targetDir } : {}),
					});
		if (restored.ok) {
			uiHotApplied = false;
			uiBackupDir = null;
			uiBundleSha256 = null;
		}
	}
	return { uiHotApplied, uiBackupDir, uiBundleSha256 };
}

export function rollbackHotSlot(slotsDir: string, env?: NodeJS.ProcessEnv): HotSlotsState | null {
	const current = readHotSlotsState(slotsDir);
	if (!isSafeSlotId(current.previousSlot)) return null;
	const targetDir = join(slotsDir, SLOTS_SUBDIR, current.previousSlot);
	if (!existsSync(targetDir)) return null;
	const rolled = readSlotRollbackMeta(targetDir);
	const ui = restoreUiOnRollback(slotsDir, current, env);
	const next: HotSlotsState = {
		...current,
		activeSlot: current.previousSlot,
		previousSlot: current.activeSlot,
		activeVersion: rolled.version,
		activeSeq: rolled.seq,
		activeCommitSha: rolled.commitSha,
		...ui,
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
	writeHotSlotsStateAtomic(slotsDir, next);
	return next;
}
