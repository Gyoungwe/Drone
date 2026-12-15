import { compareSemver, fetchAllowlistedBytes } from "../nsh-updater";
import {
	MAX_UI_BUNDLE_BYTES,
	type NshHotManifest,
	resolveHotUpdatePublicKeys,
	verifyNshHotManifest,
} from "../nsh-updater-crypto";
import {
	type ApplyHotUpdateUiState,
	applyHotUpdateToSlot,
	readHotSlotsState,
	resolveHotSlotsDir,
	rollbackHotSlot,
	writeHotSlotsStateAtomic,
} from "../nsh-updater-slots";
import { applyUiHotUpdate, restoreUiFromBackup } from "../nsh-updater-ui";
import {
	type HotUpdateApplyResult,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
	type UpdateChannel,
	type UpdateCheckResult,
	type UpdateStatusSnapshot,
} from "../types";
import {
	buildUpdateStatus,
	detectInstallMethod,
	effectiveVersion,
	emitUpdateProgress,
	fetchRemoteHotBundle,
	findHomebrewBinary,
	isHotUpdateEligible,
	resolveShellVersion,
	runHomebrewUpgrade,
	type UpdateHandlerOptions,
} from "./updates-env";
import { requestAppRestart } from "./updates-restart";

export type { UpdateHandlerOptions } from "./updates-env";

const MAX_TARBALL_BYTES = 128 * 1024 * 1024;

interface PersistCheckParams {
	readonly slotsDir: string;
	readonly shellVersion: string;
	readonly checkedAt: string;
	readonly result: UpdateCheckResult;
	readonly manifest: NshHotManifest | null;
	readonly latestVersion: string;
	readonly homebrewUpgradeAvailable: boolean;
}

function persistUpdateCheckState(params: PersistCheckParams): UpdateCheckResult {
	const latestState = readHotSlotsState(params.slotsDir);
	const latestCurrentVersion = effectiveVersion(params.shellVersion, latestState);
	const channel: UpdateChannel = latestState.channel ?? "stable";
	const hotUpdateAvailable =
		params.result.verified && params.manifest
			? isHotUpdateEligible(params.manifest, latestCurrentVersion, params.shellVersion, latestState, channel)
			: false;
	const mergedResult: UpdateCheckResult = {
		...params.result,
		channel,
		currentVersion: latestCurrentVersion,
		hotUpdateAvailable,
		updateAvailable:
			hotUpdateAvailable ||
			params.homebrewUpgradeAvailable ||
			compareSemver(params.latestVersion, latestCurrentVersion) > 0,
	};
	writeHotSlotsStateAtomic(params.slotsDir, {
		...latestState,
		lastCheckedAt: params.checkedAt,
		lastCheckResult: mergedResult,
	});
	return mergedResult;
}

async function performUpdateCheck(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	withPersistLock: <T>(fn: () => T | Promise<T>) => Promise<T> = async (fn) => fn(),
) {
	const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
	const state = readHotSlotsState(slotsDir);
	const channel: UpdateChannel = state.channel ?? "stable";
	const shellVersion = resolveShellVersion(opts, env);
	const currentVersion = effectiveVersion(shellVersion, state);
	const checkedAt = new Date().toISOString();
	const remote = await fetchRemoteHotBundle(env, opts.fetchImpl, channel);
	const publicKeys = resolveHotUpdatePublicKeys(remote.loopbackBaseUrl, env);

	let verified = false;
	let hotUpdateAvailable = false;
	let assetBytes: number | null = null;
	let reason: string | undefined;
	let manifest: NshHotManifest | null = null;
	let slotId: string | null = null;

	if (remote.rawManifestBytes && remote.sigBase64) {
		const check = verifyNshHotManifest(remote.rawManifestBytes, remote.sigBase64, {
			highWaterSeq: state.highWaterSeq,
			shellVersion,
			publicKeys,
		});
		if (check.ok) {
			verified = true;
			manifest = check.manifest;
			slotId = check.slotId;
			assetBytes = check.manifest.bundle.bytes + (check.manifest.uiBundle?.bytes ?? 0);
			hotUpdateAvailable = isHotUpdateEligible(check.manifest, currentVersion, shellVersion, state, channel);
		} else {
			reason = check.reason;
		}
	}

	const latestVersion = manifest?.version ?? (remote.latestVersion || currentVersion);
	const homebrewUpgradeAvailable =
		findHomebrewBinary(env, platform) !== null && compareSemver(latestVersion, shellVersion) > 0;
	const result: UpdateCheckResult = {
		currentVersion,
		latestVersion,
		updateAvailable:
			hotUpdateAvailable || homebrewUpgradeAvailable || compareSemver(latestVersion, currentVersion) > 0,
		hotUpdateAvailable,
		homebrewUpgradeAvailable,
		installMethod: detectInstallMethod(env, platform),
		releaseNotes: remote.releaseNotes,
		assetBytes,
		verified,
		...(reason ? { reason } : {}),
		checkedAt,
		channel,
		latestSeq: manifest?.seq ?? null,
		latestCommitSha: manifest?.commitSha ?? null,
		hasUiBundle: Boolean(manifest?.uiBundle),
	};
	const persisted = await withPersistLock(() =>
		persistUpdateCheckState({
			slotsDir,
			shellVersion,
			checkedAt,
			result,
			manifest,
			latestVersion,
			homebrewUpgradeAvailable,
		}),
	);
	return { result: persisted, remote, manifest, slotId };
}

async function applyVerifiedUiBundle(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	slotsDir: string,
	slotId: string,
	manifest: NshHotManifest,
	remote: { readonly uiTarballUrl?: string | null; readonly loopbackBaseUrl?: string },
	steps: string[],
): Promise<{ readonly uiState?: ApplyHotUpdateUiState; readonly uiSkippedReason?: string }> {
	if (!manifest.uiBundle) return {};
	if (!remote.uiTarballUrl) {
		return { uiSkippedReason: `UI bundle asset URL missing: ${manifest.uiBundle.filename}` };
	}
	emitUpdateProgress(ctx, "downloading", 72, `Downloading ${manifest.uiBundle.filename}`, manifest.version);
	const uiBytes = await fetchAllowlistedBytes(remote.uiTarballUrl, {
		fetchImpl: opts.fetchImpl,
		maxBytes: MAX_UI_BUNDLE_BYTES,
		allowLoopbackBaseUrl: remote.loopbackBaseUrl,
	});
	const uiRes = applyUiHotUpdate({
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
}

async function verifyAndDownloadCoreTarball(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	shellVersion: string,
	highWaterSeq: number,
	checked: Awaited<ReturnType<typeof performUpdateCheck>>,
	steps: string[],
) {
	const { manifest, remote } = checked;
	if (!checked.result.verified || !manifest || !remote.rawManifestBytes || !remote.sigBase64) {
		const reason = checked.result.reason ?? "No verified hot-update manifest available";
		emitUpdateProgress(ctx, "error", 100, reason);
		throw new NshHostError("UPDATE_VERIFY_FAILED", reason);
	}
	if (!checked.result.hotUpdateAvailable) {
		const reason = checked.result.reason ?? "No eligible hot update available";
		emitUpdateProgress(ctx, "error", 100, reason, manifest.version);
		throw new NshHostError("UPDATE_NOT_AVAILABLE", reason);
	}
	if (!remote.tarballUrl) {
		const reason = `Tarball asset not found: ${manifest.bundle.filename}`;
		emitUpdateProgress(ctx, "error", 100, reason);
		throw new NshHostError("UPDATE_ASSET_MISSING", reason);
	}
	emitUpdateProgress(ctx, "downloading", 35, `Downloading ${manifest.bundle.filename}`, manifest.version);
	const tarballBytes = await fetchAllowlistedBytes(remote.tarballUrl, {
		fetchImpl: opts.fetchImpl,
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
	if (!fullVerify.ok) {
		emitUpdateProgress(ctx, "error", 100, fullVerify.reason, manifest.version);
		throw new NshHostError("UPDATE_VERIFY_FAILED", fullVerify.reason);
	}
	steps.push("verified:ed25519+sha256");
	return {
		tarballBytes,
		fullVerify,
		rawManifestBytes: remote.rawManifestBytes,
		sigBase64: remote.sigBase64,
		remote,
	};
}

async function applyHotUpdate(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): Promise<HotUpdateApplyResult> {
	const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
	const shellVersion = resolveShellVersion(opts, env);
	const prevState = readHotSlotsState(slotsDir);
	const previousVersion = effectiveVersion(shellVersion, prevState);
	const steps: string[] = [];

	emitUpdateProgress(ctx, "checking", 10, "Checking signed NSH hot-update manifest");
	const checked = await performUpdateCheck(ctx, opts, env, platform);
	steps.push(`checked:${checked.result.latestVersion}`);

	const { tarballBytes, fullVerify, rawManifestBytes, sigBase64, remote } =
		await verifyAndDownloadCoreTarball(ctx, opts, env, shellVersion, prevState.highWaterSeq, checked, steps);
	const { uiState, uiSkippedReason } = await applyVerifiedUiBundle(
		ctx,
		opts,
		env,
		slotsDir,
		fullVerify.slotId,
		fullVerify.manifest,
		remote,
		steps,
	);
	emitUpdateProgress(
		ctx,
		"extracting",
		80,
		"Extracting bundle into isolated A/B slot",
		fullVerify.manifest.version,
	);
	const applied = applyHotUpdateToSlot({
		slotsDir,
		slotId: fullVerify.slotId,
		manifest: fullVerify.manifest,
		rawManifestBytes,
		sigBase64,
		tarballBytes,
		...(uiState ? { uiState } : {}),
	});
	if (!applied.ok) {
		if (uiState?.applied) restoreUiFromBackup(uiState.backupDir, uiState.targetDir);
		emitUpdateProgress(ctx, "error", 100, applied.reason, fullVerify.manifest.version);
		throw new NshHostError("UPDATE_APPLY_FAILED", applied.reason);
	}
	steps.push(`switched:${applied.state.activeSlot}`);
	const status = buildUpdateStatus(shellVersion, applied.state, env, platform);
	emitUpdateProgress(ctx, "done", 100, `Updated to ${status.currentVersion}`, status.currentVersion);
	return {
		ok: true,
		previousVersion,
		activeVersion: status.currentVersion,
		activeSlot: applied.state.activeSlot,
		highWaterSeq: applied.state.highWaterSeq,
		restartRecommended: status.restartRecommended,
		steps,
		status,
		...(fullVerify.manifest.uiBundle
			? { uiApplied: Boolean(uiState?.applied), ...(uiSkippedReason ? { uiSkippedReason } : {}) }
			: {}),
	};
}

export function createUpdateHandlers(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions = {},
): Record<string, RpcHandler> {
	const env = opts.env ?? process.env;
	const platform = opts.platform ?? process.platform;
	const status = () => {
		const state = readHotSlotsState(resolveHotSlotsDir(ctx.agentDir, env));
		return buildUpdateStatus(resolveShellVersion(opts, env), state, env, platform);
	};
	let activeMutation: string | null = null;
	let activeMutationDone: Promise<void> = Promise.resolve();
	const withUpdateLock = async <T>(
		name: string,
		fn: () => Promise<T> | T,
		lockOpts?: { readonly wait?: boolean },
	): Promise<T> => {
		while (activeMutation) {
			if (!lockOpts?.wait) {
				throw new NshHostError(
					"UPDATE_IN_PROGRESS",
					`Another update operation is in progress: ${activeMutation}`,
				);
			}
			await activeMutationDone;
		}
		activeMutation = name;
		let release!: () => void;
		activeMutationDone = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			return await fn();
		} finally {
			activeMutation = null;
			release();
		}
	};
	const setChannel = (rawChannel: unknown): Promise<UpdateStatusSnapshot> =>
		withUpdateLock("setChannel", () => {
			if (rawChannel !== "stable" && rawChannel !== "rolling") {
				throw new NshHostError("INVALID_ARGUMENT", "Update channel must be 'stable' or 'rolling'");
			}
			const channel: UpdateChannel = rawChannel;
			const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
			const prev = readHotSlotsState(slotsDir);
			const next = { ...prev, channel };
			writeHotSlotsStateAtomic(slotsDir, next);
			return buildUpdateStatus(resolveShellVersion(opts, env), next, env, platform);
		});
	const rollback = (): Promise<UpdateStatusSnapshot> =>
		withUpdateLock("rollback", () => {
			const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
			const rolled = rollbackHotSlot(slotsDir);
			if (!rolled) {
				throw new NshHostError("UPDATE_ROLLBACK_UNAVAILABLE", "No previous hot-update slot available");
			}
			return buildUpdateStatus(resolveShellVersion(opts, env), rolled, env, platform);
		});
	return {
		"updates.status": status,
		"updates.check": async () =>
			(
				await performUpdateCheck(ctx, opts, env, platform, (persist) =>
					withUpdateLock("checkPersist", persist, { wait: true }),
				)
			).result,
		"updates.applyHotUpdate": () =>
			withUpdateLock("applyHotUpdate", () => applyHotUpdate(ctx, opts, env, platform)),
		"updates.upgradeHomebrew": () =>
			withUpdateLock("upgradeHomebrew", () => runHomebrewUpgrade(ctx, opts, env, platform)),
		"updates.setChannel": setChannel,
		"updates.rollback": rollback,
		"updates.restartApp": () => requestAppRestart({ env, platform }),
	};
}
