import { fetchAllowlistedBytes } from "../nsh-updater";
import { MAX_UI_BUNDLE_BYTES, type NshHotManifest } from "../nsh-updater-crypto";
import {
	applyUiNshPackageUpdate,
	hasEmbeddedNshPkgTrust,
	resolveNshPkgBaseDir,
	resolveNshPkgNextPath,
	type StagedFileIdentity,
} from "../nsh-updater-nshpkg";
import type { ApplyHotUpdateUiState } from "../nsh-updater-slots";
import { applyUiHotUpdate } from "../nsh-updater-ui";
import type { NshHostContext } from "../types";
import { emitUpdateProgress, type UpdateHandlerOptions } from "./updates-env";
import { isWindowsFileLockError, UI_DOWNLOAD_TIMEOUT_MS } from "./updates-policy";

const PROGRESS_THROTTLE_MS = 250;
const WINDOWS_UI_LOCK_MESSAGE =
	"UI 文件正被运行中的进程占用，本次已跳过 UI 热替换，将在重启或升级安装包后生效 / UI files are locked by a running process on Windows";

export interface StagedNextPkgRollback {
	readonly targetPath: string;
	readonly sha256: string;
	readonly stagedIdentity: StagedFileIdentity;
}

export type UiApplyOutcome = {
	readonly uiState?: ApplyHotUpdateUiState;
	readonly uiSkippedReason?: string;
	readonly stagedNextPkg?: StagedNextPkgRollback;
};

export interface UiStageSignalOptions {
	readonly silent?: boolean;
	readonly signal?: AbortSignal;
}

export function emitIfNotSilent(
	ctx: NshHostContext,
	silent: boolean | undefined,
	stage: Parameters<typeof emitUpdateProgress>[1],
	percent: number,
	message: string,
	version?: string,
): void {
	if (!silent) emitUpdateProgress(ctx, stage, percent, message, version);
}

export function createByteProgressEmitter(
	ctx: NshHostContext,
	version: string,
	label: string,
	startPct: number,
	endPct: number,
	silent?: boolean,
): (loaded: number, total: number | null) => void {
	if (silent) return () => undefined;
	let lastAt = 0;
	let lastPct = startPct;
	return (loaded, total) => {
		const ratio = total && total > 0 ? Math.min(1, loaded / total) : 0;
		const pct = Math.round(startPct + ratio * (endPct - startPct));
		const now = Date.now();
		if (now - lastAt < PROGRESS_THROTTLE_MS && pct - lastPct < 2) return;
		lastAt = now;
		lastPct = pct;
		emitUpdateProgress(ctx, "downloading", pct, label, version);
	};
}

async function applyVerifiedUiNshPackage(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	manifest: NshHotManifest,
	remote: { readonly uiPackageUrl?: string | null; readonly loopbackBaseUrl?: string },
	steps: string[],
	runOpts?: UiStageSignalOptions,
): Promise<UiApplyOutcome> {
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
	emitIfNotSilent(ctx, runOpts?.silent, "downloading", 72, `Downloading ${uiPkg.filename}`, manifest.version);
	try {
		const pkgBytes = await fetchAllowlistedBytes(remote.uiPackageUrl, {
			fetchImpl: opts.fetchImpl,
			timeoutMs: UI_DOWNLOAD_TIMEOUT_MS,
			...(opts.stallTimeoutMs !== undefined ? { stallTimeoutMs: opts.stallTimeoutMs } : {}),
			maxBytes: MAX_UI_BUNDLE_BYTES,
			allowLoopbackBaseUrl: remote.loopbackBaseUrl,
			signal: runOpts?.signal,
			onProgress: createByteProgressEmitter(
				ctx,
				manifest.version,
				`Downloading ${uiPkg.filename}`,
				72,
				79,
				runOpts?.silent,
			),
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
		emitIfNotSilent(
			ctx,
			runOpts?.silent,
			"error",
			100,
			error instanceof Error ? error.message : String(error),
			manifest.version,
		);
		throw error;
	}
}

export async function applyVerifiedUiBundle(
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
	runOpts?: UiStageSignalOptions,
): Promise<UiApplyOutcome> {
	if (!opts.uiHotUpdateImpl && manifest.uiPackage && hasEmbeddedNshPkgTrust(env, platform)) {
		return applyVerifiedUiNshPackage(ctx, opts, env, platform, manifest, remote, steps, runOpts);
	}
	if (!manifest.uiBundle) return {};
	if (!remote.uiTarballUrl) {
		return { uiSkippedReason: `UI bundle asset URL missing: ${manifest.uiBundle.filename}` };
	}
	emitIfNotSilent(
		ctx,
		runOpts?.silent,
		"downloading",
		72,
		`Downloading ${manifest.uiBundle.filename}`,
		manifest.version,
	);
	let uiBytes: Buffer;
	try {
		uiBytes = await fetchAllowlistedBytes(remote.uiTarballUrl, {
			fetchImpl: opts.fetchImpl,
			timeoutMs: UI_DOWNLOAD_TIMEOUT_MS,
			...(opts.stallTimeoutMs !== undefined ? { stallTimeoutMs: opts.stallTimeoutMs } : {}),
			maxBytes: MAX_UI_BUNDLE_BYTES,
			allowLoopbackBaseUrl: remote.loopbackBaseUrl,
			signal: runOpts?.signal,
		});
	} catch (error) {
		emitIfNotSilent(
			ctx,
			runOpts?.silent,
			"error",
			100,
			error instanceof Error ? error.message : String(error),
			manifest.version,
		);
		throw error;
	}
	const applyUi = opts.uiHotUpdateImpl ?? applyUiHotUpdate;
	try {
		const uiRes = applyUi({ slotsDir, slotId, uiBundle: manifest.uiBundle, uiTarballBytes: uiBytes, env });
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
		emitIfNotSilent(
			ctx,
			runOpts?.silent,
			"error",
			100,
			error instanceof Error ? error.message : String(error),
			manifest.version,
		);
		throw error;
	}
}
