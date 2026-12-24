import { compareSemver } from "../nsh-updater";
import { type NshHotManifest, resolveHotUpdatePublicKeys, verifyNshHotManifest } from "../nsh-updater-crypto";
import { hasEmbeddedNshPkgTrust } from "../nsh-updater-nshpkg";
import {
	readHotSlotsState,
	resolveHotSlotsDir,
	rollbackHotSlot,
	writeHotSlotsStateAtomic,
} from "../nsh-updater-slots";
import {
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
	effectiveHighWaterSeq,
	effectiveVersion,
	fetchRemoteHotBundle,
	findHomebrewBinary,
	isHotUpdateEligible,
	isManifestChannelCompatible,
	resolveShellVersion,
	type UpdateHandlerOptions,
} from "./updates-env";
import { runHomebrewUpgrade } from "./updates-homebrew";
import { type EvaluatedCheck, runApplyHotUpdate } from "./updates-hot";
import {
	buildTrustedReleaseUrls,
	computeShellUpgradeState,
	formatShellUpgradeReason,
	TRUSTED_RELEASES_LATEST_URL,
} from "./updates-policy";
import { requestAppRestartAsync } from "./updates-restart";

export type { UpdateHandlerOptions } from "./updates-env";

interface PersistCheckParams {
	readonly slotsDir: string;
	readonly shellVersion: string;
	readonly checkedAt: string;
	readonly result: UpdateCheckResult;
	readonly manifest: NshHotManifest | null;
	readonly minShellVersion: string | null;
	readonly latestVersion: string;
	readonly homebrewUpgradeAvailable: boolean;
	readonly verificationFailed: boolean;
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
			? isHotUpdateEligible(params.manifest, latestCurrentVersion, params.shellVersion, latestState, channel)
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
	writeHotSlotsStateAtomic(params.slotsDir, {
		...latestState,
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
		hotUpdateAvailable: isHotUpdateEligible(check.manifest, currentVersion, shellVersion, state, channel),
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

async function performUpdateCheck(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	withPersistLock: <T>(fn: () => T | Promise<T>) => Promise<T> = async (fn) => fn(),
): Promise<EvaluatedCheck> {
	const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
	const state = readHotSlotsState(slotsDir);
	const channel: UpdateChannel = state.channel ?? "stable";
	const shellVersion = resolveShellVersion(opts, env);
	const currentVersion = effectiveVersion(shellVersion, state);
	const checkedAt = new Date().toISOString();
	const remote = await fetchRemoteHotBundle(env, opts.fetchImpl, channel);
	const publicKeys = resolveHotUpdatePublicKeys(remote.loopbackBaseUrl, env);
	const evaluated = evaluateRemoteManifest(
		remote.rawManifestBytes,
		remote.sigBase64,
		shellVersion,
		currentVersion,
		state,
		channel,
		publicKeys,
		hasEmbeddedNshPkgTrust(env, platform),
	);
	const latestVersion = evaluated.verificationFailed
		? currentVersion
		: (evaluated.manifest?.version ?? (remote.latestVersion || currentVersion));
	const installMethod = detectInstallMethod(env, platform);
	const homebrewUpgradeAvailable =
		!evaluated.verificationFailed &&
		installMethod === "homebrew-cask" &&
		findHomebrewBinary(env, platform) !== null &&
		compareSemver(latestVersion, shellVersion) > 0;
	const result = buildCheckResult({
		currentVersion,
		shellVersion,
		latestVersion,
		installMethod,
		homebrewUpgradeAvailable,
		evaluated,
		releaseNotes: evaluated.verificationFailed ? "" : remote.releaseNotes,
		checkedAt,
		channel,
		platform,
	});
	const persisted = await withPersistLock(() =>
		persistUpdateCheckState({
			slotsDir,
			shellVersion,
			checkedAt,
			result,
			manifest: evaluated.manifest,
			minShellVersion: evaluated.minShellVersion,
			latestVersion,
			homebrewUpgradeAvailable,
			verificationFailed: evaluated.verificationFailed,
		}),
	);
	return { result: persisted, remote, manifest: evaluated.manifest, slotId: evaluated.slotId };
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
	const withUpdateLock = async <T>(name: string, fn: () => Promise<T> | T, wait = false): Promise<T> => {
		while (activeMutation) {
			if (!wait) {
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
	return {
		"updates.status": status,
		"updates.check": async () =>
			(await performUpdateCheck(ctx, opts, env, platform, (p) => withUpdateLock("checkPersist", p, true)))
				.result,
		"updates.applyHotUpdate": () =>
			withUpdateLock("applyHotUpdate", () =>
				runApplyHotUpdate(ctx, opts, env, platform, () => performUpdateCheck(ctx, opts, env, platform)),
			),
		"updates.upgradeHomebrew": () =>
			withUpdateLock("upgradeHomebrew", () => runHomebrewUpgrade(ctx, opts, env, platform)),
		"updates.setChannel": (rawChannel: unknown): Promise<UpdateStatusSnapshot> =>
			withUpdateLock("setChannel", () => {
				if (rawChannel !== "stable" && rawChannel !== "rolling") {
					throw new NshHostError("INVALID_ARGUMENT", "Update channel must be 'stable' or 'rolling'");
				}
				const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
				const next = { ...readHotSlotsState(slotsDir), channel: rawChannel as UpdateChannel };
				writeHotSlotsStateAtomic(slotsDir, next);
				return buildUpdateStatus(resolveShellVersion(opts, env), next, env, platform);
			}),
		"updates.rollback": (): Promise<UpdateStatusSnapshot> =>
			withUpdateLock("rollback", () => {
				const rolled = rollbackHotSlot(resolveHotSlotsDir(ctx.agentDir, env), env);
				if (!rolled) {
					throw new NshHostError("UPDATE_ROLLBACK_UNAVAILABLE", "No previous hot-update slot available");
				}
				return buildUpdateStatus(resolveShellVersion(opts, env), rolled, env, platform);
			}),
		"updates.restartApp": () => requestAppRestartAsync({ env, platform }),
	};
}
