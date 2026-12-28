import { compareSemver } from "../nsh-updater";
import { type NshHotManifest, resolveHotUpdatePublicKeys, verifyNshHotManifest } from "../nsh-updater-crypto";
import { hasEmbeddedNshPkgTrust, readEmbeddedShellBuildNumber } from "../nsh-updater-nshpkg";
import { readHotSlotsState, resolveHotSlotsDir, writeHotSlotsStateAtomic } from "../nsh-updater-slots";
import { readRunningSlotInfo } from "../nsh-updater-staged";
import { CLEARED_STAGED_METADATA, removeStateStagedNshPackage } from "../nsh-updater-state-io";
import type { NshHostContext, UpdateChannel, UpdateCheckResult } from "../types";
import { enrichCheckWithChangelog } from "./updates-changelog";
import {
	detectInstallMethod,
	effectiveHighWaterSeq,
	effectiveVersion,
	fetchRemoteHotBundle,
	findHomebrewBinary,
	isHotUpdateEligible,
	isManifestChannelCompatible,
	resolveShellVersion,
	type UpdateHandlerOptions,
} from "./updates-env";
import type { EvaluatedCheck } from "./updates-hot";
import {
	buildTrustedReleaseUrls,
	computeShellUpgradeState,
	formatShellUpgradeReason,
	type HotEligibilityRuntime,
	TRUSTED_RELEASES_LATEST_URL,
} from "./updates-policy";

interface PersistCheckParams {
	readonly slotsDir: string;
	readonly shellVersion: string;
	readonly env: NodeJS.ProcessEnv;
	readonly platform: NodeJS.Platform;
	readonly runtime: HotEligibilityRuntime;
	readonly checkedAt: string;
	readonly result: UpdateCheckResult;
	readonly manifest: NshHotManifest | null;
	readonly minShellVersion: string | null;
	readonly latestVersion: string;
	readonly homebrewUpgradeAvailable: boolean;
	readonly verificationFailed: boolean;
	readonly clearSkip?: boolean;
}

function clearSupersededStagingOnColdUpgrade(
	latestState: ReturnType<typeof readHotSlotsState>,
	slotsDir: string,
	shellVersion: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	latestVersion: string,
): Partial<ReturnType<typeof readHotSlotsState>> {
	const running = readRunningSlotInfo(slotsDir, shellVersion, latestState, env, platform);
	if (!latestState.activeSlot || latestState.activeSlot === running.runningSlot) return {};
	let olderThanTarget = !latestState.activeVersion;
	if (latestState.activeVersion) {
		try {
			olderThanTarget = compareSemver(latestState.activeVersion, latestVersion) < 0;
		} catch {
			olderThanTarget = true;
		}
	}
	if (!olderThanTarget) return {};
	removeStateStagedNshPackage(latestState, env, platform);
	return {
		activeSlot: running.runningSlot,
		activeVersion: running.runningSlot ? running.runningVersion : null,
		activeSeq: running.runningSlot ? running.runningSeq : 0,
		activeCommitSha: running.runningSlot ? running.runningCommitSha : null,
		...CLEARED_STAGED_METADATA,
	};
}

function persistUpdateCheckState(params: PersistCheckParams): UpdateCheckResult {
	const latestState = readHotSlotsState(params.slotsDir);
	const channel: UpdateChannel = latestState.channel ?? "stable";
	if (params.result.channel && params.result.channel !== channel) {
		return params.result;
	}
	const latestCurrentVersion = effectiveVersion(params.shellVersion, latestState);
	const hotUpdateAvailable =
		params.result.verified && params.manifest
			? isHotUpdateEligible(
					params.manifest,
					latestCurrentVersion,
					params.shellVersion,
					latestState,
					channel,
					params.runtime,
				)
			: false;
	const { shellUpgradeRequired } = computeShellUpgradeState({
		shellVersion: params.shellVersion,
		currentVersion: latestCurrentVersion,
		latestVersion: params.latestVersion,
		minShellVersion: params.minShellVersion,
		verified: params.result.verified,
		hotUpdateAvailable,
	});
	const mergedResult: UpdateCheckResult = {
		...params.result,
		channel,
		currentVersion: latestCurrentVersion,
		hotUpdateAvailable,
		shellUpgradeRequired,
		updateAvailable: params.verificationFailed
			? false
			: hotUpdateAvailable ||
				params.homebrewUpgradeAvailable ||
				shellUpgradeRequired ||
				compareSemver(params.latestVersion, latestCurrentVersion) > 0,
	};
	const preserveVerified = params.verificationFailed && latestState.lastCheckResult?.verified === true;
	const clearedStaging =
		!params.verificationFailed && shellUpgradeRequired
			? clearSupersededStagingOnColdUpgrade(
					latestState,
					params.slotsDir,
					params.shellVersion,
					params.env,
					params.platform,
					params.latestVersion,
				)
			: {};
	writeHotSlotsStateAtomic(params.slotsDir, {
		...latestState,
		...clearedStaging,
		...(params.clearSkip ? { skippedVersion: null, skippedSeq: null, skippedAt: null } : {}),
		lastCheckedAt: params.checkedAt,
		lastCheckResult: preserveVerified ? latestState.lastCheckResult : mergedResult,
	});
	return mergedResult;
}

function evaluateRemoteManifest(
	raw: Buffer | null,
	sig: string | null,
	shellVersion: string,
	currentVersion: string,
	state: ReturnType<typeof readHotSlotsState>,
	channel: UpdateChannel,
	publicKeys: Readonly<Record<string, string>>,
	preferUiPackage: boolean,
	runtime: HotEligibilityRuntime,
) {
	const empty = {
		verified: false,
		verificationFailed: false,
		hotUpdateAvailable: false,
		assetBytes: null,
		manifest: null as NshHotManifest | null,
		slotId: null as string | null,
		minShellVersion: null as string | null,
	};
	if (raw === null && sig === null) return { ...empty, reason: undefined };
	if (raw === null || !sig || !sig.trim()) {
		return {
			...empty,
			verificationFailed: true,
			reason: "Hot-update manifest or signature is missing or empty",
		};
	}
	const check = verifyNshHotManifest(raw, sig, {
		highWaterSeq: effectiveHighWaterSeq(state, channel),
		shellVersion,
		allowEqualSeq: channel === "rolling",
		publicKeys,
	});
	if (!check.ok) {
		if (check.code === "shell-incompatible" && check.manifest) {
			if (!isManifestChannelCompatible(check.manifest, channel)) {
				return {
					...empty,
					verificationFailed: true,
					reason: `manifest channel '${check.manifest.channel ?? "stable"}' != '${channel}'`,
				};
			}
			return {
				...empty,
				verified: true,
				manifest: check.manifest,
				minShellVersion: check.manifest.minShellVersion,
				reason: formatShellUpgradeReason(shellVersion, check.manifest.minShellVersion),
			};
		}
		return { ...empty, verificationFailed: true, reason: check.reason };
	}
	if (!isManifestChannelCompatible(check.manifest, channel)) {
		return {
			...empty,
			verificationFailed: true,
			reason: `manifest channel '${check.manifest.channel ?? "stable"}' != '${channel}'`,
		};
	}
	const uiBytes =
		preferUiPackage && check.manifest.uiPackage
			? check.manifest.uiPackage.bytes
			: (check.manifest.uiBundle?.bytes ?? check.manifest.uiPackage?.bytes ?? 0);
	return {
		verified: true,
		verificationFailed: false,
		hotUpdateAvailable: isHotUpdateEligible(
			check.manifest,
			currentVersion,
			shellVersion,
			state,
			channel,
			runtime,
		),
		assetBytes: check.manifest.bundle.bytes + uiBytes,
		reason: undefined,
		manifest: check.manifest,
		slotId: check.slotId,
		minShellVersion: check.manifest.minShellVersion,
	};
}

function buildCheckResult(params: {
	readonly currentVersion: string;
	readonly shellVersion: string;
	readonly latestVersion: string;
	readonly installMethod: UpdateCheckResult["installMethod"];
	readonly homebrewUpgradeAvailable: boolean;
	readonly evaluated: ReturnType<typeof evaluateRemoteManifest>;
	readonly releaseNotes: string;
	readonly checkedAt: string;
	readonly channel: UpdateChannel;
	readonly platform: NodeJS.Platform;
}): UpdateCheckResult {
	const { evaluated, shellVersion, latestVersion, currentVersion, homebrewUpgradeAvailable } = params;
	const { shellUpgradeRequired } = computeShellUpgradeState({
		shellVersion,
		currentVersion,
		latestVersion,
		minShellVersion: evaluated.minShellVersion,
		verified: evaluated.verified,
		hotUpdateAvailable: evaluated.hotUpdateAvailable,
	});
	const { releaseUrl, downloadUrl } = evaluated.verificationFailed
		? { releaseUrl: TRUSTED_RELEASES_LATEST_URL, downloadUrl: TRUSTED_RELEASES_LATEST_URL }
		: buildTrustedReleaseUrls(latestVersion, params.platform);
	return {
		currentVersion,
		latestVersion,
		updateAvailable: evaluated.verificationFailed
			? false
			: evaluated.hotUpdateAvailable ||
				homebrewUpgradeAvailable ||
				shellUpgradeRequired ||
				compareSemver(latestVersion, currentVersion) > 0,
		hotUpdateAvailable: evaluated.hotUpdateAvailable,
		homebrewUpgradeAvailable,
		installMethod: params.installMethod,
		releaseNotes: params.releaseNotes,
		assetBytes: evaluated.assetBytes,
		verified: evaluated.verified,
		...(evaluated.reason ? { reason: evaluated.reason } : {}),
		checkedAt: params.checkedAt,
		channel: params.channel,
		latestSeq: evaluated.manifest?.seq ?? null,
		latestCommitSha: evaluated.manifest?.commitSha ?? null,
		hasUiBundle: Boolean(evaluated.manifest?.uiBundle || evaluated.manifest?.uiPackage),
		minShellVersion: evaluated.minShellVersion,
		shellUpgradeRequired,
		releaseUrl,
		downloadUrl,
	};
}

async function resolveAndEnrichCheckResult(params: {
	readonly evaluated: ReturnType<typeof evaluateRemoteManifest>;
	readonly remote: Awaited<ReturnType<typeof fetchRemoteHotBundle>>;
	readonly slotsDir: string;
	readonly shellVersion: string;
	readonly currentVersion: string;
	readonly state: ReturnType<typeof readHotSlotsState>;
	readonly channel: UpdateChannel;
	readonly env: NodeJS.ProcessEnv;
	readonly platform: NodeJS.Platform;
	readonly opts: UpdateHandlerOptions;
	readonly checkedAt: string;
	readonly signal?: AbortSignal;
}) {
	const { evaluated, remote, shellVersion, currentVersion, platform, env } = params;
	const latestVersion = evaluated.verificationFailed
		? currentVersion
		: (evaluated.manifest?.version ?? (remote.latestVersion || currentVersion));
	const installMethod = detectInstallMethod(env, platform);
	const homebrewUpgradeAvailable =
		!evaluated.verificationFailed &&
		installMethod === "homebrew-cask" &&
		findHomebrewBinary(env, platform) !== null &&
		compareSemver(latestVersion, shellVersion) > 0;
	const baseResult = buildCheckResult({
		currentVersion,
		shellVersion,
		latestVersion,
		installMethod,
		homebrewUpgradeAvailable,
		evaluated,
		releaseNotes: evaluated.verificationFailed ? "" : remote.releaseNotes,
		checkedAt: params.checkedAt,
		channel: params.channel,
		platform,
	});
	const result =
		!evaluated.verificationFailed && baseResult.updateAvailable
			? await enrichCheckWithChangelog({
					baseResult,
					slotsDir: params.slotsDir,
					shellVersion,
					state: params.state,
					channel: params.channel,
					env,
					platform,
					fetchImpl: params.opts.fetchImpl,
					loopbackBaseUrl: remote.loopbackBaseUrl,
					releaseNotes: remote.releaseNotes,
					toSeq: evaluated.manifest?.seq ?? 0,
					signal: params.signal,
				})
			: baseResult;
	return { result, latestVersion, homebrewUpgradeAvailable };
}

export async function performUpdateCheck(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	withPersistLock: <T>(fn: () => T | Promise<T>) => Promise<T> = async (fn) => fn(),
	checkOpts?: { readonly signal?: AbortSignal; readonly clearSkip?: boolean },
): Promise<EvaluatedCheck> {
	const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
	const state = readHotSlotsState(slotsDir);
	const channel: UpdateChannel = state.channel ?? "stable";
	const shellVersion = resolveShellVersion(opts, env);
	const currentVersion = effectiveVersion(shellVersion, state);
	const checkedAt = new Date().toISOString();
	const remote = await fetchRemoteHotBundle(env, opts.fetchImpl, channel, {
		signal: checkOpts?.signal,
		stallTimeoutMs: opts.stallTimeoutMs,
	});
	const running = readRunningSlotInfo(slotsDir, shellVersion, state, env, platform);
	const runtime: HotEligibilityRuntime = {
		runningVersion: running.runningVersion,
		shellBuildNumber: readEmbeddedShellBuildNumber(env, platform),
		runningHostSha256: ctx.hostEntrySha256?.trim() || env.DRONE_NSH_HOST_SHA256?.trim() || null,
	};
	const evaluated = evaluateRemoteManifest(
		remote.rawManifestBytes,
		remote.sigBase64,
		shellVersion,
		currentVersion,
		state,
		channel,
		resolveHotUpdatePublicKeys(remote.loopbackBaseUrl, env),
		hasEmbeddedNshPkgTrust(env, platform),
		runtime,
	);
	const { result, latestVersion, homebrewUpgradeAvailable } = await resolveAndEnrichCheckResult({
		evaluated,
		remote,
		slotsDir,
		shellVersion,
		currentVersion,
		state,
		channel,
		env,
		platform,
		opts,
		checkedAt,
		signal: checkOpts?.signal,
	});
	const persisted = await withPersistLock(() =>
		persistUpdateCheckState({
			slotsDir,
			shellVersion,
			env,
			platform,
			runtime,
			checkedAt,
			result,
			manifest: evaluated.manifest,
			minShellVersion: evaluated.minShellVersion,
			latestVersion,
			homebrewUpgradeAvailable,
			verificationFailed: evaluated.verificationFailed,
			clearSkip: checkOpts?.clearSkip,
		}),
	);
	return { result: persisted, remote, manifest: evaluated.manifest, slotId: evaluated.slotId };
}
