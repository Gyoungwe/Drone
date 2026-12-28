import { fetchAllowlistedBytes } from "../nsh-updater";
import { type NshHotManifest, resolveHotUpdatePublicKeys, verifyNshHotManifest } from "../nsh-updater-crypto";
import { removeStagedUiNshPackage } from "../nsh-updater-nshpkg";
import { applyHotUpdateToSlot, readHotSlotsState, resolveHotSlotsDir } from "../nsh-updater-slots";
import { restoreUiFromBackup } from "../nsh-updater-ui";
import {
	type HotUpdateApplyResult,
	type NshHostContext,
	NshHostError,
	type UpdateChannel,
	type UpdateCheckResult,
} from "../types";
import { sanitizeChangelogMarkdown } from "./updates-changelog";
import {
	buildUpdateStatus,
	effectiveHighWaterSeq,
	effectiveVersion,
	resolveShellVersion,
	type UpdateHandlerOptions,
} from "./updates-env";
import {
	applyVerifiedUiBundle,
	createByteProgressEmitter,
	emitIfNotSilent,
	type StagedNextPkgRollback,
} from "./updates-hot-ui";
import { countActiveRunningSessions } from "./updates-interrupted";
import { CORE_DOWNLOAD_TIMEOUT_MS, firstNonEmpty } from "./updates-policy";

const MAX_TARBALL_BYTES = 128 * 1024 * 1024;

export interface ApplyHotUpdateRunOptions {
	readonly silent?: boolean;
	readonly isBackgroundStage?: boolean;
	readonly signal?: AbortSignal;
	readonly prechecked?: EvaluatedCheck;
}

export interface EvaluatedCheck {
	readonly result: UpdateCheckResult;
	readonly remote: {
		readonly rawManifestBytes: Buffer | null;
		readonly sigBase64: string | null;
		readonly tarballUrl: string | null;
		readonly uiTarballUrl?: string | null;
		readonly uiPackageUrl?: string | null;
		readonly loopbackBaseUrl?: string;
	};
	readonly manifest: NshHotManifest | null;
	readonly slotId: string | null;
}

async function verifyAndDownloadCoreTarball(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	shellVersion: string,
	highWaterSeq: number,
	checked: EvaluatedCheck,
	steps: string[],
	runOpts?: ApplyHotUpdateRunOptions,
) {
	const { manifest, remote } = checked;
	const fail = (code: string, reason: string, version?: string): NshHostError => {
		emitIfNotSilent(ctx, runOpts?.silent, "error", 100, reason, version);
		return new NshHostError(code, reason);
	};
	if (!checked.result.verified || !manifest || !remote.rawManifestBytes || !remote.sigBase64) {
		throw fail("UPDATE_VERIFY_FAILED", checked.result.reason ?? "No verified hot-update manifest available");
	}
	if (!checked.result.hotUpdateAvailable) {
		throw fail(
			"UPDATE_NOT_AVAILABLE",
			checked.result.reason ?? "No eligible hot update available",
			manifest.version,
		);
	}
	if (!remote.tarballUrl) {
		throw fail("UPDATE_ASSET_MISSING", `Tarball asset not found: ${manifest.bundle.filename}`);
	}
	emitIfNotSilent(
		ctx,
		runOpts?.silent,
		"downloading",
		35,
		`Downloading ${manifest.bundle.filename}`,
		manifest.version,
	);
	const tarballBytes = await fetchAllowlistedBytes(remote.tarballUrl, {
		fetchImpl: opts.fetchImpl,
		timeoutMs: CORE_DOWNLOAD_TIMEOUT_MS,
		...(opts.stallTimeoutMs !== undefined ? { stallTimeoutMs: opts.stallTimeoutMs } : {}),
		maxBytes: MAX_TARBALL_BYTES,
		allowLoopbackBaseUrl: remote.loopbackBaseUrl,
		signal: runOpts?.signal,
		onProgress: createByteProgressEmitter(
			ctx,
			manifest.version,
			`Downloading ${manifest.bundle.filename}`,
			35,
			62,
			runOpts?.silent,
		),
	});
	steps.push(`downloaded:${tarballBytes.byteLength}B`);
	emitIfNotSilent(
		ctx,
		runOpts?.silent,
		"verifying",
		65,
		"Verifying Ed25519 signature and SHA-256",
		manifest.version,
	);
	const fullVerify = verifyNshHotManifest(remote.rawManifestBytes, remote.sigBase64, {
		highWaterSeq,
		shellVersion,
		publicKeys: resolveHotUpdatePublicKeys(remote.loopbackBaseUrl, env),
		expectedTarballBytes: tarballBytes,
	});
	if (!fullVerify.ok) throw fail("UPDATE_VERIFY_FAILED", fullVerify.reason, manifest.version);
	steps.push("verified:ed25519+sha256");
	return {
		tarballBytes,
		fullVerify,
		rawManifestBytes: remote.rawManifestBytes,
		sigBase64: remote.sigBase64,
		remote,
	};
}

function commitSlotWithUiRollback(
	ctx: NshHostContext,
	params: Parameters<typeof applyHotUpdateToSlot>[0],
	version: string,
	stagedNextPkg?: StagedNextPkgRollback,
	silent?: boolean,
) {
	const failApply = (reason: string): never => {
		if (stagedNextPkg) {
			removeStagedUiNshPackage(stagedNextPkg.targetPath, stagedNextPkg.sha256, stagedNextPkg.stagedIdentity);
		} else if (params.uiState?.applied) {
			restoreUiFromBackup(params.uiState.backupDir, params.uiState.targetDir);
		}
		emitIfNotSilent(ctx, silent, "error", 100, reason, version);
		throw new NshHostError("UPDATE_APPLY_FAILED", reason);
	};
	let applied: ReturnType<typeof applyHotUpdateToSlot>;
	try {
		applied = applyHotUpdateToSlot(params);
	} catch (error) {
		return failApply(error instanceof Error ? error.message : String(error));
	}
	if (!applied.ok) return failApply(applied.reason);
	return applied;
}

function buildApplyResult(params: {
	readonly previousVersion: string;
	readonly status: ReturnType<typeof buildUpdateStatus>;
	readonly applied: {
		readonly state: { readonly activeSlot: string | null };
		readonly superseded?: boolean;
	};
	readonly steps: readonly string[];
	readonly manifest: NshHotManifest;
	readonly uiApplied: boolean;
	readonly uiSkippedReason?: string;
}): HotUpdateApplyResult & { readonly superseded?: boolean } {
	return {
		ok: true,
		previousVersion: params.previousVersion,
		activeVersion: params.status.currentVersion,
		activeSlot: params.applied.state.activeSlot,
		highWaterSeq: params.status.highWaterSeq,
		restartRecommended: params.status.restartRecommended,
		steps: params.steps,
		status: params.status,
		...(params.applied.superseded ? { superseded: true } : {}),
		...(params.manifest.uiBundle || params.manifest.uiPackage
			? {
					uiApplied: params.uiApplied,
					...(params.uiSkippedReason ? { uiSkippedReason: params.uiSkippedReason } : {}),
				}
			: {}),
	};
}

function buildSlotCommitParams(params: {
	readonly slotsDir: string;
	readonly slotId: string;
	readonly manifest: NshHotManifest;
	readonly rawManifestBytes: Uint8Array;
	readonly sigBase64: string;
	readonly tarballBytes: Uint8Array;
	readonly env: NodeJS.ProcessEnv;
	readonly checked: EvaluatedCheck;
	readonly uiState?: Parameters<typeof applyHotUpdateToSlot>[0]["uiState"];
	readonly stagedNshPkg?: StagedNextPkgRollback;
	readonly selfCheckImpl?: UpdateHandlerOptions["selfCheckImpl"];
	readonly runOpts?: ApplyHotUpdateRunOptions;
}): Parameters<typeof applyHotUpdateToSlot>[0] {
	return {
		slotsDir: params.slotsDir,
		slotId: params.slotId,
		manifest: params.manifest,
		rawManifestBytes: params.rawManifestBytes,
		sigBase64: params.sigBase64,
		tarballBytes: params.tarballBytes,
		runningSlot: params.env.DRONE_ACTIVE_HOT_SLOT?.trim() || null,
		isBackgroundStage: params.runOpts?.isBackgroundStage === true,
		stagedNotesZh:
			firstNonEmpty(
				params.checked.result.notesZh,
				sanitizeChangelogMarkdown(params.checked.result.releaseNotes),
			) || null,
		stagedNotesEn:
			firstNonEmpty(
				params.checked.result.notesEn,
				sanitizeChangelogMarkdown(params.checked.result.releaseNotes),
			) || null,
		...(params.checked.result.changelogEntries
			? { stagedChangelog: params.checked.result.changelogEntries }
			: {}),
		...(params.uiState ? { uiState: params.uiState } : {}),
		...(params.stagedNshPkg ? { stagedNshPkg: params.stagedNshPkg } : {}),
		...(params.selfCheckImpl ? { selfCheck: params.selfCheckImpl } : {}),
	};
}

async function stageVerifiedBundles(params: {
	readonly ctx: NshHostContext;
	readonly opts: UpdateHandlerOptions;
	readonly env: NodeJS.ProcessEnv;
	readonly platform: NodeJS.Platform;
	readonly slotsDir: string;
	readonly shellVersion: string;
	readonly highWaterSeq: number;
	readonly checked: EvaluatedCheck;
	readonly steps: string[];
	readonly runOpts?: ApplyHotUpdateRunOptions;
}) {
	const core = await verifyAndDownloadCoreTarball(
		params.ctx,
		params.opts,
		params.env,
		params.shellVersion,
		params.highWaterSeq,
		params.checked,
		params.steps,
		params.runOpts,
	);
	const ui = await applyVerifiedUiBundle(
		params.ctx,
		params.opts,
		params.env,
		params.platform,
		params.slotsDir,
		core.fullVerify.slotId,
		core.fullVerify.manifest,
		core.remote,
		params.steps,
		params.runOpts,
	);
	emitIfNotSilent(
		params.ctx,
		params.runOpts?.silent,
		"extracting",
		80,
		"Extracting bundle into A/B slot",
		core.fullVerify.manifest.version,
	);
	const slotParams = buildSlotCommitParams({
		slotsDir: params.slotsDir,
		slotId: core.fullVerify.slotId,
		manifest: core.fullVerify.manifest,
		rawManifestBytes: core.rawManifestBytes,
		sigBase64: core.sigBase64,
		tarballBytes: core.tarballBytes,
		env: params.env,
		checked: params.checked,
		uiState: ui.uiState,
		stagedNshPkg: ui.stagedNextPkg,
		selfCheckImpl: params.opts.selfCheckImpl,
		runOpts: params.runOpts,
	});
	const applied = commitSlotWithUiRollback(
		params.ctx,
		slotParams,
		core.fullVerify.manifest.version,
		ui.stagedNextPkg,
		params.runOpts?.silent,
	);
	return { applied, manifest: core.fullVerify.manifest, ui };
}

export async function runApplyHotUpdate(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	performCheck: () => Promise<EvaluatedCheck>,
	runOpts?: ApplyHotUpdateRunOptions,
): Promise<HotUpdateApplyResult & { readonly superseded?: boolean }> {
	const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
	const shellVersion = resolveShellVersion(opts, env);
	const prev = readHotSlotsState(slotsDir);
	const previousVersion = effectiveVersion(shellVersion, prev);
	const channel: UpdateChannel = prev.channel ?? "stable";
	const steps: string[] = [];

	emitIfNotSilent(ctx, runOpts?.silent, "checking", 10, "Checking signed NSH hot-update manifest");
	const checked = runOpts?.prechecked ?? (await performCheck());
	steps.push(`checked:${checked.result.latestVersion}`);

	const highWaterSeq = effectiveHighWaterSeq(prev, channel);
	const { applied, manifest, ui } = await stageVerifiedBundles({
		ctx,
		opts,
		env,
		platform,
		slotsDir,
		shellVersion,
		highWaterSeq,
		checked,
		steps,
		runOpts,
	});
	steps.push(`switched:${applied.state.activeSlot}`);
	const status = buildUpdateStatus(shellVersion, applied.state, env, platform, {
		slotsDir,
		activeSessionsCount: countActiveRunningSessions(ctx),
	});
	emitIfNotSilent(
		ctx,
		runOpts?.silent,
		"done",
		100,
		`Updated to ${status.currentVersion}`,
		status.currentVersion,
	);
	return buildApplyResult({
		previousVersion,
		status,
		applied,
		steps,
		manifest,
		uiApplied: Boolean(ui.uiState?.applied),
		uiSkippedReason: ui.uiSkippedReason,
	});
}
