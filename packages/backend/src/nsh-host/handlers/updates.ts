import {
	readHotSlotsState,
	readHotSlotsStateWithStatus,
	resolveHotSlotsDir,
	rollbackHotSlot,
	writeHotSlotsStateAtomic,
} from "../nsh-updater-slots";
import { syncBootedSlotState } from "../nsh-updater-staged";
import {
	type AppRestartResult,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
	type UpdateStatusSnapshot,
} from "../types";
import { performUpdateCheck } from "./updates-check";
import { buildUpdateStatus, resolveShellVersion, type UpdateHandlerOptions } from "./updates-env";
import { runHomebrewUpgrade } from "./updates-homebrew";
import { runApplyHotUpdate } from "./updates-hot";
import {
	captureInterruptedSessionsSnapshot,
	clearInterruptedOnRestartSnapshot,
	countActiveRunningSessions,
	readInterruptedOnRestartSnapshot,
} from "./updates-interrupted";
import { requestAppRestartAsync } from "./updates-restart";
import {
	buildUpdateStateChangedEvent,
	createUpdateScheduler,
	getUpdateScheduler,
	persistPreferencesPatch,
	persistSkipVersion,
	registerUpdateScheduler,
	type UpdateSchedulerHandle,
	unregisterUpdateScheduler,
} from "./updates-scheduler";

export type { UpdateHandlerOptions } from "./updates-env";

type UpdateLockFn = <T>(name: string, fn: () => Promise<T> | T, wait?: boolean) => Promise<T>;

const lockRegistry = new WeakMap<NshHostContext, UpdateLockFn>();
const restartInFlightRegistry = new WeakMap<NshHostContext, Promise<AppRestartResult>>();

function getOrCreateUpdateLock(ctx: NshHostContext): UpdateLockFn {
	const existing = lockRegistry.get(ctx);
	if (existing) return existing;
	let activeMutation: string | null = null;
	let activeMutationDone: Promise<void> = Promise.resolve();
	const withUpdateLock: UpdateLockFn = async (name, fn, wait = false) => {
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
		let release: (() => void) | undefined;
		activeMutationDone = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			return await fn();
		} finally {
			activeMutation = null;
			release?.();
		}
	};
	lockRegistry.set(ctx, withUpdateLock);
	return withUpdateLock;
}

export function startBackgroundUpdateScheduler(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions = {},
	onDiagnostic?: (message: string) => void,
): UpdateSchedulerHandle {
	const env = opts.env ?? process.env;
	const platform = opts.platform ?? process.platform;
	const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
	const loaded = readHotSlotsStateWithStatus(slotsDir);
	if (!loaded.corrupt) {
		const synced = syncBootedSlotState(loaded.state, env, resolveShellVersion(opts, env), platform);
		if (synced.changed) writeHotSlotsStateAtomic(slotsDir, synced.state);
	}
	const withUpdateLock = getOrCreateUpdateLock(ctx);
	const getStatus = () =>
		buildUpdateStatus(resolveShellVersion(opts, env), readHotSlotsState(slotsDir), env, platform, {
			slotsDir,
			activeSessionsCount: countActiveRunningSessions(ctx),
		});
	const scheduler = createUpdateScheduler({
		ctx,
		env,
		platform,
		initialDelayMs: opts.autoUpdateInitialDelayMs,
		onDiagnostic,
		getStatus,
		checkUpdate: (signal) =>
			performUpdateCheck(ctx, opts, env, platform, (p) => withUpdateLock("bgCheckPersist", p, true), {
				signal,
			}),
		stageHotUpdate: (checked, signal) =>
			withUpdateLock("backgroundStage", async () => {
				const res = await runApplyHotUpdate(ctx, opts, env, platform, () => Promise.resolve(checked), {
					silent: true,
					isBackgroundStage: true,
					signal,
					prechecked: checked,
				});
				return { status: res.status, superseded: res.superseded === true };
			}),
	});
	registerUpdateScheduler(ctx, scheduler);
	scheduler.start();
	ctx.onClose?.(() => {
		scheduler.stop();
		unregisterUpdateScheduler(ctx);
	});
	return scheduler;
}

async function handleRestartApp(
	ctx: NshHostContext,
	snap: UpdateStatusSnapshot,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): Promise<AppRestartResult> {
	const existing = restartInFlightRegistry.get(ctx);
	if (existing) return existing;
	const run = (async (): Promise<AppRestartResult> => {
		const captured = await captureInterruptedSessionsSnapshot(ctx, {
			reason: "update-restart",
			targetVersion: snap.stagedVersion ?? snap.currentVersion,
		}).catch(() => null);
		const result = await requestAppRestartAsync({ env, platform });
		if (!result.ok) {
			if (captured) clearInterruptedOnRestartSnapshot(ctx.agentDir);
			restartInFlightRegistry.delete(ctx);
			return result;
		}
		ctx.emitEvent(
			buildUpdateStateChangedEvent({
				stage: "restarting",
				snapshot: snap,
				activeSessionsCount: countActiveRunningSessions(ctx),
				notify: false,
			}),
		);
		return result;
	})();
	restartInFlightRegistry.set(ctx, run);
	return run;
}

function createChannelAndPrefHandlers(params: {
	readonly ctx: NshHostContext;
	readonly slotsDir: string;
	readonly env: NodeJS.ProcessEnv;
	readonly withUpdateLock: UpdateLockFn;
	readonly status: () => UpdateStatusSnapshot;
	readonly emitSync: (snapshot: UpdateStatusSnapshot) => void;
}): Record<string, RpcHandler> {
	const { ctx, slotsDir, env, withUpdateLock, status, emitSync } = params;
	return {
		"updates.setChannel": async (rawChannel: unknown): Promise<UpdateStatusSnapshot> => {
			if (rawChannel !== "stable" && rawChannel !== "rolling") {
				throw new NshHostError("INVALID_ARGUMENT", "Update channel must be 'stable' or 'rolling'");
			}
			getUpdateScheduler(ctx)?.abortActiveDownload();
			return withUpdateLock(
				"setChannel",
				() => {
					writeHotSlotsStateAtomic(slotsDir, { ...readHotSlotsState(slotsDir), channel: rawChannel });
					const snapshot = status();
					getUpdateScheduler(ctx)?.reschedule();
					emitSync(snapshot);
					return snapshot;
				},
				true,
			);
		},
		"updates.setPreferences": (rawPatch: unknown): Promise<UpdateStatusSnapshot> =>
			withUpdateLock("setPreferences", () => {
				persistPreferencesPatch(slotsDir, rawPatch);
				const snapshot = status();
				getUpdateScheduler(ctx)?.reschedule();
				emitSync(snapshot);
				return snapshot;
			}),
		"updates.skipVersion": (rawInput: unknown): Promise<UpdateStatusSnapshot> =>
			withUpdateLock("skipVersion", () => {
				persistSkipVersion(slotsDir, rawInput);
				const snapshot = status();
				emitSync(snapshot);
				return snapshot;
			}),
		"updates.rollback": (): Promise<UpdateStatusSnapshot> => {
			getUpdateScheduler(ctx)?.abortActiveDownload();
			return withUpdateLock(
				"rollback",
				() => {
					if (!rollbackHotSlot(slotsDir, env)) {
						throw new NshHostError("UPDATE_ROLLBACK_UNAVAILABLE", "No previous hot-update slot available");
					}
					return status();
				},
				true,
			);
		},
	};
}

export function createUpdateHandlers(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions = {},
): Record<string, RpcHandler> {
	const env = opts.env ?? process.env;
	const platform = opts.platform ?? process.platform;
	const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
	const withUpdateLock = getOrCreateUpdateLock(ctx);
	const status = () =>
		buildUpdateStatus(resolveShellVersion(opts, env), readHotSlotsState(slotsDir), env, platform, {
			slotsDir,
			activeSessionsCount: countActiveRunningSessions(ctx),
		});
	const emitSync = (snapshot: UpdateStatusSnapshot) =>
		ctx.emitEvent(
			buildUpdateStateChangedEvent({
				stage: snapshot.stage ?? "idle",
				snapshot,
				activeSessionsCount: countActiveRunningSessions(ctx),
				notify: false,
			}),
		);
	return {
		"updates.status": status,
		"updates.check": async () =>
			(
				await performUpdateCheck(ctx, opts, env, platform, (p) => withUpdateLock("checkPersist", p, true), {
					clearSkip: true,
				})
			).result,
		"updates.applyHotUpdate": () => {
			getUpdateScheduler(ctx)?.abortActiveDownload();
			return withUpdateLock(
				"applyHotUpdate",
				() => runApplyHotUpdate(ctx, opts, env, platform, () => performUpdateCheck(ctx, opts, env, platform)),
				true,
			);
		},
		"updates.upgradeHomebrew": () =>
			withUpdateLock("upgradeHomebrew", () => runHomebrewUpgrade(ctx, opts, env, platform)),
		...createChannelAndPrefHandlers({ ctx, slotsDir, env, withUpdateLock, status, emitSync }),
		"updates.getInterruptedOnRestart": () => readInterruptedOnRestartSnapshot(ctx.agentDir),
		"updates.clearInterruptedOnRestart": () => clearInterruptedOnRestartSnapshot(ctx.agentDir),
		"updates.restartApp": () => handleRestartApp(ctx, status(), env, platform),
	};
}
