import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { UpdateChannel, UpdateCheckResult } from "@gyoungwe/drone-contracts/nsh-protocol";
import { atomicWriteFileSync } from "../atomic-write";
import { droneDir } from "../storage/drone-dir";
import { compareSemver } from "./nsh-updater";
import {
	NSH_HOT_MANIFEST_FILENAME,
	NSH_HOT_MANIFEST_SIG_FILENAME,
	type NshHotManifest,
	verifyTarballBuffer,
} from "./nsh-updater-crypto";
import { runSlotSelfCheck, type SlotSelfCheckFn } from "./nsh-updater-self-check";
import { extractHotTarGzSafe } from "./nsh-updater-tar";
import { resolveWritableUiTargetDir, restoreUiFromBackup } from "./nsh-updater-ui";

export { extractHotTarGzSafe, type SafeTarExtractResult } from "./nsh-updater-tar";

const STATE_FILENAME = "state.json";
const SLOTS_SUBDIR = "slots";
const SAFE_SLOT_RE = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;

function isSafeSlotId(slotId: string | null | undefined): slotId is string {
	return typeof slotId === "string" && SAFE_SLOT_RE.test(slotId) && !slotId.includes("..");
}

function reconcileCheckResultAfterApply(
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
}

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
}

export type ApplyHotUpdateSlotResult =
	| { readonly ok: true; readonly slotDir: string; readonly state: HotSlotsState; readonly fileCount: number }
	| { readonly ok: false; readonly reason: string; readonly rolledBack: boolean };

export function defaultHotSlotsState(): HotSlotsState {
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
	};
}

export function resolveHotSlotsDir(agentDir: string, env: NodeJS.ProcessEnv = process.env): string {
	const override = env.DRONE_UPDATE_STATE_DIR?.trim();
	if (override && isAbsolute(override) && !override.includes("\0")) return resolve(override);
	return join(droneDir(agentDir), "nsh", "hot-slots");
}

function parseChannel(raw: unknown): UpdateChannel {
	return raw === "rolling" ? "rolling" : "stable";
}

const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
const safeSeq = (v: unknown): number =>
	typeof v === "number" && Number.isSafeInteger(v) ? Math.max(0, v) : 0;

export function readHotSlotsState(slotsDir: string): HotSlotsState {
	const filePath = join(slotsDir, STATE_FILENAME);
	if (!existsSync(filePath)) return defaultHotSlotsState();
	try {
		const stat = lstatSync(filePath);
		if (stat.isSymbolicLink() || !stat.isFile()) return defaultHotSlotsState();
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<HotSlotsState>;
		return {
			schemaVersion: 1,
			channel: parseChannel(parsed.channel),
			activeVersion: strOrNull(parsed.activeVersion),
			activeSlot: strOrNull(parsed.activeSlot),
			activeSeq: safeSeq(parsed.activeSeq),
			activeCommitSha: strOrNull(parsed.activeCommitSha),
			previousSlot: strOrNull(parsed.previousSlot),
			highWaterSeq: safeSeq(parsed.highWaterSeq),
			rollingHighWaterSeq: safeSeq(parsed.rollingHighWaterSeq),
			lastCheckedAt: strOrNull(parsed.lastCheckedAt),
			lastAppliedAt: strOrNull(parsed.lastAppliedAt),
			lastCheckResult: parsed.lastCheckResult ?? null,
			uiHotApplied: parsed.uiHotApplied === true,
			uiBackupDir: strOrNull(parsed.uiBackupDir),
			uiTargetDir: strOrNull(parsed.uiTargetDir),
			uiBundleSha256: strOrNull(parsed.uiBundleSha256),
		};
	} catch {
		return defaultHotSlotsState();
	}
}

export function writeHotSlotsStateAtomic(slotsDir: string, state: HotSlotsState): void {
	atomicWriteFileSync(join(slotsDir, STATE_FILENAME), `${JSON.stringify(state, null, 2)}\n`, {
		mode: 0o600,
		dirMode: 0o700,
	});
}

function auditSlotTreeNoSymlinks(dir: string): void {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		const st = lstatSync(full);
		if (st.isSymbolicLink()) throw new Error(`Symlink forbidden in slot: ${entry}`);
		if (st.isDirectory()) auditSlotTreeNoSymlinks(full);
		else if (!st.isFile()) throw new Error(`Non-regular file forbidden in slot: ${entry}`);
	}
}

function buildNextHotSlotsState(
	prevState: HotSlotsState,
	params: ApplyHotUpdateSlotParams,
	nowIso: string,
): HotSlotsState {
	const isRolling = params.manifest.channel === "rolling";
	return {
		schemaVersion: 1,
		channel: prevState.channel ?? "stable",
		activeVersion: params.manifest.version,
		activeSlot: params.slotId,
		activeSeq: params.manifest.seq,
		activeCommitSha: params.manifest.commitSha ?? null,
		previousSlot: prevState.activeSlot !== params.slotId ? prevState.activeSlot : prevState.previousSlot,
		highWaterSeq: isRolling ? prevState.highWaterSeq : Math.max(prevState.highWaterSeq, params.manifest.seq),
		rollingHighWaterSeq: isRolling
			? Math.max(prevState.rollingHighWaterSeq ?? 0, params.manifest.seq)
			: (prevState.rollingHighWaterSeq ?? 0),
		lastCheckedAt: prevState.lastCheckedAt ?? nowIso,
		lastAppliedAt: nowIso,
		lastCheckResult: reconcileCheckResultAfterApply(
			prevState.lastCheckResult,
			params.manifest.version,
			params.manifest.seq,
		),
		uiHotApplied: params.uiState?.applied ?? prevState.uiHotApplied ?? false,
		uiBackupDir: params.uiState?.applied
			? (params.uiState.backupDir ?? null)
			: (prevState.uiBackupDir ?? null),
		uiTargetDir: params.uiState?.applied
			? (params.uiState.targetDir ?? null)
			: (prevState.uiTargetDir ?? null),
		uiBundleSha256: params.uiState?.applied
			? (params.uiState.bundleSha256 ?? null)
			: (prevState.uiBundleSha256 ?? null),
	};
}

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

function lstatOrNull(targetPath: string): ReturnType<typeof lstatSync> | null {
	try {
		return lstatSync(targetPath);
	} catch (error) {
		if ((error as { code?: unknown })?.code === "ENOENT") return null;
		throw error;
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
		// Best-effort staging cleanup; do not block slot rollback.
	}
	try {
		if (movedExistingToBackup && existsSync(backupDir)) {
			rmSync(finalSlotDir, { recursive: true, force: true });
			renameSync(backupDir, finalSlotDir);
			return true;
		}
		if (movedStagingToFinal) {
			rmSync(finalSlotDir, { recursive: true, force: true });
			return true;
		}
	} catch {
		return false;
	}
	return false;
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
		const extracted = extractHotTarGzSafe(params.tarballBytes, stagingDir);
		if (extracted.files.length === 0) throw new Error("Hot update archive is empty");
		writeFileSync(join(stagingDir, NSH_HOT_MANIFEST_FILENAME), params.rawManifestBytes, { mode: 0o600 });
		writeFileSync(join(stagingDir, NSH_HOT_MANIFEST_SIG_FILENAME), `${params.sigBase64.trim()}\n`, {
			mode: 0o600,
		});
		auditSlotTreeNoSymlinks(stagingDir);
		chmodSync(stagingDir, 0o700);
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
		const nextState = buildNextHotSlotsState(prevState, params, params.nowIso ?? new Date().toISOString());
		writeHotSlotsStateAtomic(params.slotsDir, nextState);
		stateCommitted = true;
		if (movedExistingToBackup) {
			try {
				(params.cleanupBackup ?? ((d) => rmSync(d, { recursive: true, force: true })))(backupDir);
			} catch {
				// Best-effort post-commit backup cleanup only; never roll back committed state.
			}
		}
		return { ok: true, slotDir: finalSlotDir, state: nextState, fileCount: extracted.files.length };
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

export function rollbackHotSlot(slotsDir: string, env?: NodeJS.ProcessEnv): HotSlotsState | null {
	const current = readHotSlotsState(slotsDir);
	if (!isSafeSlotId(current.previousSlot)) return null;
	const targetDir = join(slotsDir, SLOTS_SUBDIR, current.previousSlot);
	if (!existsSync(targetDir)) return null;
	const manifestPath = join(targetDir, NSH_HOT_MANIFEST_FILENAME);
	let rolledVersion: string | null = null;
	let rolledSeq = 0;
	let rolledCommitSha: string | null = null;
	if (existsSync(manifestPath)) {
		try {
			const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
			rolledVersion = strOrNull(parsed.version);
			rolledSeq = safeSeq(parsed.seq);
			rolledCommitSha = strOrNull(parsed.commitSha);
		} catch {
			// Fall back to null if previous slot manifest cannot be parsed.
		}
	}
	let uiHotApplied = current.uiHotApplied ?? false;
	let uiBackupDir = current.uiBackupDir ?? null;
	let uiBundleSha256 = current.uiBundleSha256 ?? null;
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
	const next: HotSlotsState = {
		...current,
		activeSlot: current.previousSlot,
		previousSlot: current.activeSlot,
		activeVersion: rolledVersion,
		activeSeq: rolledSeq,
		activeCommitSha: rolledCommitSha,
		uiHotApplied,
		uiBackupDir,
		uiBundleSha256,
	};
	writeHotSlotsStateAtomic(slotsDir, next);
	return next;
}
