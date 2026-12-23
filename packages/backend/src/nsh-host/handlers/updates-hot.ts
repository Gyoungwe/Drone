import { fetchAllowlistedBytes } from "../nsh-updater";
import {
	MAX_UI_BUNDLE_BYTES,
	type NshHotManifest,
	resolveHotUpdatePublicKeys,
	verifyNshHotManifest,
} from "../nsh-updater-crypto";
import {
	applyUiNshPackageUpdate,
	hasEmbeddedNshPkgTrust,
	removeStagedUiNshPackage,
	resolveNshPkgBaseDir,
	resolveNshPkgNextPath,
	type StagedFileIdentity,
} from "../nsh-updater-nshpkg";
import {
	type ApplyHotUpdateUiState,
	applyHotUpdateToSlot,
	readHotSlotsState,
	resolveHotSlotsDir,
} from "../nsh-updater-slots";
import { applyUiHotUpdate, restoreUiFromBackup } from "../nsh-updater-ui";
import {
	type HotUpdateApplyResult,
	type NshHostContext,
	NshHostError,
	type UpdateChannel,
	type UpdateCheckResult,
} from "../types";
import {
	buildUpdateStatus,
	effectiveHighWaterSeq,
	effectiveVersion,
	emitUpdateProgress,
	resolveShellVersion,
	type UpdateHandlerOptions,
} from "./updates-env";
import { CORE_DOWNLOAD_TIMEOUT_MS, isWindowsFileLockError, UI_DOWNLOAD_TIMEOUT_MS } from "./updates-policy";

const MAX_TARBALL_BYTES = 128 * 1024 * 1024;
const WINDOWS_UI_LOCK_MESSAGE =
	"UI 文件正被运行中的进程占用，本次已跳过 UI 热替换，将在重启或升级安装包后生效 / UI files are locked by a running process on Windows";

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

interface StagedNextPkgRollback {
	readonly targetPath: string;
	readonly sha256: string;
	readonly stagedIdentity: StagedFileIdentity;
}

async function applyVerifiedUiNshPackage(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	manifest: NshHotManifest,
	remote: { readonly uiPackageUrl?: string | null; readonly loopbackBaseUrl?: string },
	steps: string[],
): Promise<{
	readonly uiState?: ApplyHotUpdateUiState;
	readonly uiSkippedReason?: string;
	readonly stagedNextPkg?: StagedNextPkgRollback;
}> {
	const uiPkg = manifest.uiPackage;
	if (!uiPkg) return {};
	if (!remote.uiPackageUrl) {
		return { uiSkippedReason: `UI package asset URL missing: ${uiPkg.filename}` };
	}
	const targetNextPath = resolveNshPkgNextPath(env, platform);
	const baseDir = resolveNshPkgBaseDir(env, platform);
	if (!targetNextPath || !baseDir) {
		return { uiSkippedReason: `Unable to resolve updates/next.nshpkg path for platform ${platform}` };
	}
	emitUpdateProgress(ctx, "downloading", 72, `Downloading ${uiPkg.filename}`, manifest.version);
	try {
		const pkgBytes = await fetchAllowlistedBytes(remote.uiPackageUrl, {
			fetchImpl: opts.fetchImpl,
			timeoutMs: UI_DOWNLOAD_TIMEOUT_MS,
			maxBytes: MAX_UI_BUNDLE_BYTES,
			allowLoopbackBaseUrl: remote.loopbackBaseUrl,
		});
		if (pkgBytes.byteLength !== uiPkg.bytes) {
			throw new Error(`UI .nshpkg size mismatch: expected ${uiPkg.bytes}, got ${pkgBytes.byteLength}`);
		}
		const applied = applyUiNshPackageUpdate(
			{
				pkgBuffer: pkgBytes,
				expectedSha256: uiPkg.sha256,
				expectedBytes: uiPkg.bytes,
				targetNextPath,
				baseDir,
				...(env.DRONE_NSH_UI_DIR ? { forbiddenUiDir: env.DRONE_NSH_UI_DIR } : {}),
			},
			platform,
		);
		steps.push(`ui:nshpkg:${applied.sha256.slice(0, 8)}`);
		return {
			uiState: { applied: true, backupDir: null, targetDir: null, bundleSha256: applied.sha256 },
			stagedNextPkg: {
				targetPath: applied.targetPath,
				sha256: applied.sha256,
				stagedIdentity: applied.stagedIdentity,
			},
		};
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		emitUpdateProgress(ctx, "error", 100, reason, manifest.version);
		throw error;
	}
}

async function applyVerifiedUiBundle(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	slotsDir: string,
	slotId: string,
	manifest: NshHotManifest,
	remote: {
		readonly uiTarballUrl?: string | null;
		readonly uiPackageUrl?: string | null;
		readonly loopbackBaseUrl?: string;
	},
	steps: string[],
): Promise<{
	readonly uiState?: ApplyHotUpdateUiState;
	readonly uiSkippedReason?: string;
	readonly stagedNextPkg?: StagedNextPkgRollback;
}> {
	if (!opts.uiHotUpdateImpl && manifest.uiPackage && hasEmbeddedNshPkgTrust(env, platform)) {
		return applyVerifiedUiNshPackage(ctx, opts, env, platform, manifest, remote, steps);
	}
	if (!manifest.uiBundle) return {};
	if (!remote.uiTarballUrl) {
		return { uiSkippedReason: `UI bundle asset URL missing: ${manifest.uiBundle.filename}` };
	}
	emitUpdateProgress(ctx, "downloading", 72, `Downloading ${manifest.uiBundle.filename}`, manifest.version);
	let uiBytes: Buffer;
	try {
		uiBytes = await fetchAllowlistedBytes(remote.uiTarballUrl, {
			fetchImpl: opts.fetchImpl,
			timeoutMs: UI_DOWNLOAD_TIMEOUT_MS,
			maxBytes: MAX_UI_BUNDLE_BYTES,
			allowLoopbackBaseUrl: remote.loopbackBaseUrl,
		});
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		emitUpdateProgress(ctx, "error", 100, reason, manifest.version);
		throw error;
	}
	const applyUi = opts.uiHotUpdateImpl ?? applyUiHotUpdate;
	try {
		const uiRes = applyUi({
			slotsDir,
			slotId,
			uiBundle: manifest.uiBundle,
			uiTarballBytes: uiBytes,
			env,
		});
		if (uiRes.applied) {
			steps.push(`ui:applied:${manifest.uiBundle.bundleSha256.slice(0, 8)}`);
			return { uiState: uiRes };
		}
		steps.push("ui:skipped");
		return { uiSkippedReason: uiRes.skippedReason };
	} catch (error) {
		if (platform === "win32" && isWindowsFileLockError(error)) {
			steps.push("ui:skipped:locked");
			return { uiSkippedReason: WINDOWS_UI_LOCK_MESSAGE };
		}
		const reason = error instanceof Error ? error.message : String(error);
		emitUpdateProgress(ctx, "error", 100, reason, manifest.version);
		throw error;
	}
}

async function verifyAndDownloadCoreTarball(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	shellVersion: string,
	highWaterSeq: number,
	checked: EvaluatedCheck,
	steps: string[],
) {
	const { manifest, remote } = checked;
	const fail = (code: string, reason: string, version?: string): NshHostError => {
		emitUpdateProgress(ctx, "error", 100, reason, version);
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
	emitUpdateProgress(ctx, "downloading", 35, `Downloading ${manifest.bundle.filename}`, manifest.version);
	const tarballBytes = await fetchAllowlistedBytes(remote.tarballUrl, {
		fetchImpl: opts.fetchImpl,
		timeoutMs: CORE_DOWNLOAD_TIMEOUT_MS,
		maxBytes: MAX_TARBALL_BYTES,
		allowLoopbackBaseUrl: remote.loopbackBaseUrl,
	});
	steps.push(`downloaded:${tarballBytes.byteLength}B`);
	emitUpdateProgress(ctx, "verifying", 65, "Verifying Ed25519 signature and SHA-256", manifest.version);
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
) {
	const failApply = (reason: string): never => {
		if (stagedNextPkg) {
			removeStagedUiNshPackage(stagedNextPkg.targetPath, stagedNextPkg.sha256, stagedNextPkg.stagedIdentity);
		} else if (params.uiState?.applied) {
			restoreUiFromBackup(params.uiState.backupDir, params.uiState.targetDir);
		}
		emitUpdateProgress(ctx, "error", 100, reason, version);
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

export async function runApplyHotUpdate(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	performCheck: () => Promise<EvaluatedCheck>,
): Promise<HotUpdateApplyResult> {
	const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
	const shellVersion = resolveShellVersion(opts, env);
	const prev = readHotSlotsState(slotsDir);
	const previousVersion = effectiveVersion(shellVersion, prev);
	const channel: UpdateChannel = prev.channel ?? "stable";
	const steps: string[] = [];

	emitUpdateProgress(ctx, "checking", 10, "Checking signed NSH hot-update manifest");
	const checked = await performCheck();
	steps.push(`checked:${checked.result.latestVersion}`);

	const core = await verifyAndDownloadCoreTarball(
		ctx,
		opts,
		env,
		shellVersion,
		effectiveHighWaterSeq(prev, channel),
		checked,
		steps,
	);
	const { fullVerify, tarballBytes, rawManifestBytes, sigBase64, remote } = core;
	const { uiState, uiSkippedReason, stagedNextPkg } = await applyVerifiedUiBundle(
		ctx,
		opts,
		env,
		platform,
		slotsDir,
		fullVerify.slotId,
		fullVerify.manifest,
		remote,
		steps,
	);
	emitUpdateProgress(ctx, "extracting", 80, "Extracting bundle into A/B slot", fullVerify.manifest.version);
	const applied = commitSlotWithUiRollback(
		ctx,
		{
			slotsDir,
			slotId: fullVerify.slotId,
			manifest: fullVerify.manifest,
			rawManifestBytes,
			sigBase64,
			tarballBytes,
			...(uiState ? { uiState } : {}),
			...(opts.selfCheckImpl ? { selfCheck: opts.selfCheckImpl } : {}),
		},
		fullVerify.manifest.version,
		stagedNextPkg,
	);
	steps.push(`switched:${applied.state.activeSlot}`);
	const status = buildUpdateStatus(shellVersion, applied.state, env, platform);
	emitUpdateProgress(ctx, "done", 100, `Updated to ${status.currentVersion}`, status.currentVersion);
	return {
		ok: true,
		previousVersion,
		activeVersion: status.currentVersion,
		activeSlot: applied.state.activeSlot,
		highWaterSeq: status.highWaterSeq,
		restartRecommended: status.restartRecommended,
		steps,
		status,
		...(fullVerify.manifest.uiBundle || fullVerify.manifest.uiPackage
			? { uiApplied: Boolean(uiState?.applied), ...(uiSkippedReason ? { uiSkippedReason } : {}) }
			: {}),
	};
}
