import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { compareSemver, fetchAllowlistedBytes } from "../nsh-updater";
import { type NshHotManifest, resolveHotUpdatePublicKeys, verifyNshHotManifest } from "../nsh-updater-crypto";
import {
	applyHotUpdateToSlot,
	readHotSlotsState,
	resolveHotSlotsDir,
	writeHotSlotsStateAtomic,
} from "../nsh-updater-slots";
import {
	type HomebrewUpgradeResult,
	type HotUpdateApplyResult,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
	type UpdateCheckResult,
} from "../types";
import {
	buildUpdateStatus,
	detectInstallMethod,
	effectiveVersion,
	emitUpdateProgress,
	fetchRemoteHotBundle,
	findHomebrewBinary,
	resolveShellVersion,
	type UpdateHandlerOptions,
} from "./updates-env";

export type { UpdateHandlerOptions } from "./updates-env";

const execFileAsync = promisify(execFile);
const MAX_TARBALL_BYTES = 128 * 1024 * 1024;
const HOMEBREW_UPGRADE_ARGS = ["upgrade", "--cask", "gyoungwe/drone/drone"] as const;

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
	const hotUpdateAvailable =
		params.result.verified && params.manifest
			? compareSemver(params.manifest.version, latestCurrentVersion) > 0 &&
				params.manifest.seq > latestState.highWaterSeq
			: false;
	const mergedResult: UpdateCheckResult = {
		...params.result,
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
	const shellVersion = resolveShellVersion(opts, env);
	const currentVersion = effectiveVersion(shellVersion, state);
	const checkedAt = new Date().toISOString();
	const remote = await fetchRemoteHotBundle(env, opts.fetchImpl);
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
			assetBytes = check.manifest.bundle.bytes;
			hotUpdateAvailable = compareSemver(check.manifest.version, currentVersion) > 0;
		} else {
			reason = check.reason;
		}
	}

	const latestVersion = manifest?.version ?? remote.latestVersion;
	const homebrewUpgradeAvailable =
		findHomebrewBinary(env, platform) !== null && compareSemver(remote.latestVersion, shellVersion) > 0;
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

	const { manifest, remote } = checked;
	if (!checked.result.verified || !manifest || !remote.rawManifestBytes || !remote.sigBase64) {
		const reason = checked.result.reason ?? "No verified hot-update manifest available";
		emitUpdateProgress(ctx, "error", 100, reason);
		throw new NshHostError("UPDATE_VERIFY_FAILED", reason);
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
		highWaterSeq: prevState.highWaterSeq,
		shellVersion,
		publicKeys: resolveHotUpdatePublicKeys(remote.loopbackBaseUrl, env),
		expectedTarballBytes: tarballBytes,
	});
	if (!fullVerify.ok) {
		emitUpdateProgress(ctx, "error", 100, fullVerify.reason, manifest.version);
		throw new NshHostError("UPDATE_VERIFY_FAILED", fullVerify.reason);
	}
	steps.push("verified:ed25519+sha256");

	emitUpdateProgress(ctx, "extracting", 80, "Extracting bundle into isolated A/B slot", manifest.version);
	const applied = applyHotUpdateToSlot({
		slotsDir,
		slotId: fullVerify.slotId,
		manifest: fullVerify.manifest,
		rawManifestBytes: remote.rawManifestBytes,
		sigBase64: remote.sigBase64,
		tarballBytes,
	});
	if (!applied.ok) {
		emitUpdateProgress(ctx, "error", 100, applied.reason, manifest.version);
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
	};
}

async function runHomebrewUpgrade(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): Promise<HomebrewUpgradeResult> {
	const brewBin = findHomebrewBinary(env, platform);
	if (!brewBin) {
		throw new NshHostError("HOMEBREW_UNAVAILABLE", "Homebrew is only available on macOS with brew installed");
	}
	const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
	const shellVersion = resolveShellVersion(opts, env);
	emitUpdateProgress(ctx, "downloading", 30, "Running brew upgrade --cask gyoungwe/drone/drone");
	try {
		const { stdout, stderr } = await execFileAsync(brewBin, [...HOMEBREW_UPGRADE_ARGS], {
			timeout: 180_000,
			maxBuffer: 4 * 1024 * 1024,
			env,
		});
		const prevState = readHotSlotsState(slotsDir);
		const nextState = prevState.lastCheckResult
			? {
					...prevState,
					lastCheckResult: {
						...prevState.lastCheckResult,
						homebrewUpgradeAvailable: false,
						updateAvailable: prevState.lastCheckResult.hotUpdateAvailable,
					},
				}
			: prevState;
		if (nextState !== prevState) writeHotSlotsStateAtomic(slotsDir, nextState);
		const status = buildUpdateStatus(shellVersion, nextState, env, platform);
		emitUpdateProgress(ctx, "done", 100, "Homebrew Cask upgrade finished");
		return {
			ok: true,
			command: [brewBin, ...HOMEBREW_UPGRADE_ARGS],
			stdout: String(stdout ?? ""),
			stderr: String(stderr ?? ""),
			exitCode: 0,
			status,
		};
	} catch (error) {
		const err = error as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown };
		const reason = typeof err.message === "string" ? err.message : "Homebrew upgrade failed";
		const prevState = readHotSlotsState(slotsDir);
		const nextState = prevState.lastCheckResult
			? {
					...prevState,
					lastCheckResult: {
						...prevState.lastCheckResult,
						homebrewUpgradeAvailable: false,
						updateAvailable: prevState.lastCheckResult.hotUpdateAvailable,
					},
				}
			: prevState;
		if (nextState !== prevState) writeHotSlotsStateAtomic(slotsDir, nextState);
		const status = buildUpdateStatus(shellVersion, nextState, env, platform);
		emitUpdateProgress(ctx, "error", 100, reason);
		return {
			ok: false,
			command: [brewBin, ...HOMEBREW_UPGRADE_ARGS],
			stdout: String(err.stdout ?? ""),
			stderr: String(err.stderr ?? ""),
			exitCode: typeof err.code === "number" ? err.code : 1,
			status,
			reason,
		};
	}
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
	};
}
