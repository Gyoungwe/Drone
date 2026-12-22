import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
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
			activeVersion: typeof parsed.activeVersion === "string" ? parsed.activeVersion : null,
			activeSlot: typeof parsed.activeSlot === "string" ? parsed.activeSlot : null,
			activeSeq:
				typeof parsed.activeSeq === "number" && Number.isSafeInteger(parsed.activeSeq)
					? Math.max(0, parsed.activeSeq)
					: 0,
			activeCommitSha: typeof parsed.activeCommitSha === "string" ? parsed.activeCommitSha : null,
			previousSlot: typeof parsed.previousSlot === "string" ? parsed.previousSlot : null,
			highWaterSeq:
				typeof parsed.highWaterSeq === "number" && Number.isSafeInteger(parsed.highWaterSeq)
					? Math.max(0, parsed.highWaterSeq)
					: 0,
			rollingHighWaterSeq:
				typeof parsed.rollingHighWaterSeq === "number" && Number.isSafeInteger(parsed.rollingHighWaterSeq)
					? Math.max(0, parsed.rollingHighWaterSeq)
					: 0,
			lastCheckedAt: typeof parsed.lastCheckedAt === "string" ? parsed.lastCheckedAt : null,
			lastAppliedAt: typeof parsed.lastAppliedAt === "string" ? parsed.lastAppliedAt : null,
			lastCheckResult: parsed.lastCheckResult ?? null,
			uiHotApplied: parsed.uiHotApplied === true,
			uiBackupDir: typeof parsed.uiBackupDir === "string" ? parsed.uiBackupDir : null,
			uiTargetDir: typeof parsed.uiTargetDir === "string" ? parsed.uiTargetDir : null,
			uiBundleSha256: typeof parsed.uiBundleSha256 === "string" ? parsed.uiBundleSha256 : null,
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
	const slotsRoot = join(params.slotsDir, SLOTS_SUBDIR);
	mkdirSync(slotsRoot, { recursive: true, mode: 0o700 });
	const finalSlotDir = join(slotsRoot, params.slotId);
	const stagingDir = join(slotsRoot, `.staging-${params.slotId}-${randomBytes(4).toString("hex")}`);
	const backupDir = join(slotsRoot, `.backup-${params.slotId}-${randomBytes(4).toString("hex")}`);
	let movedExistingToBackup = false;
	let movedStagingToFinal = false;

	try {
		const extracted = extractHotTarGzSafe(params.tarballBytes, stagingDir);
		if (extracted.files.length === 0) throw new Error("Hot update archive is empty");
		writeFileSync(join(stagingDir, NSH_HOT_MANIFEST_FILENAME), params.rawManifestBytes, { mode: 0o600 });
		writeFileSync(join(stagingDir, NSH_HOT_MANIFEST_SIG_FILENAME), `${params.sigBase64.trim()}\n`, {
			mode: 0o600,
		});
		auditSlotTreeNoSymlinks(stagingDir);
		chmodSync(stagingDir, 0o700);

		if (existsSync(finalSlotDir)) {
			renameSync(finalSlotDir, backupDir);
			movedExistingToBackup = true;
		}
		renameSync(stagingDir, finalSlotDir);
		movedStagingToFinal = true;

		const selfCheck = params.selfCheck ?? runSlotSelfCheck;
		const checkResult = selfCheck(finalSlotDir, params.manifest);
		if (!checkResult.ok) {
			throw new Error(checkResult.reason);
		}

		const nextState = buildNextHotSlotsState(prevState, params, params.nowIso ?? new Date().toISOString());
		writeHotSlotsStateAtomic(params.slotsDir, nextState);
		if (movedExistingToBackup) rmSync(backupDir, { recursive: true, force: true });
		return { ok: true, slotDir: finalSlotDir, state: nextState, fileCount: extracted.files.length };
	} catch (error) {
		rmSync(stagingDir, { recursive: true, force: true });
		let rolledBack = false;
		if (movedExistingToBackup && existsSync(backupDir)) {
			rmSync(finalSlotDir, { recursive: true, force: true });
			renameSync(backupDir, finalSlotDir);
			rolledBack = true;
		} else if (movedStagingToFinal) {
			rmSync(finalSlotDir, { recursive: true, force: true });
			rolledBack = true;
		}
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
			const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
				version?: unknown;
				seq?: unknown;
				commitSha?: unknown;
			};
			if (typeof parsed.version === "string") rolledVersion = parsed.version;
			if (typeof parsed.seq === "number" && Number.isSafeInteger(parsed.seq) && parsed.seq > 0) {
				rolledSeq = parsed.seq;
			}
			if (typeof parsed.commitSha === "string") rolledCommitSha = parsed.commitSha;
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
