import type {
	UpdateChannel,
	UpdateCheckInterval,
	UpdateLifecycleStage,
	UpdatePreferencesPatch,
	UpdateSkipInput,
	UpdateStateChangedEvent,
	UpdateStatusSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { hasEmbeddedNshPkgTrust } from "../nsh-updater-nshpkg";
import {
	type HotSlotsState,
	readHotSlotsState,
	resolveHotSlotsDir,
	writeHotSlotsStateAtomic,
} from "../nsh-updater-slots";
import { isUpdateSkipped, resolveUpdatePreferences } from "../nsh-updater-staged";
import { type NshHostContext, NshHostError } from "../types";
import type { EvaluatedCheck } from "./updates-hot";
import { countActiveRunningSessions } from "./updates-interrupted";

export const INITIAL_AUTO_UPDATE_DELAY_MS = 15_000;
export const UPDATE_CHECK_INTERVAL_MS: Readonly<Record<UpdateCheckInterval, number | null>> = {
	auto: 30 * 60_000,
	hours: 4 * 60 * 60_000,
	daily: 24 * 60 * 60_000,
	manual: null,
};
export const UPDATE_BACKOFF_MS: readonly number[] = [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];

export interface UpdateSchedulerHandle {
	start(): void;
	stop(): void;
	reschedule(): void;
	abortActiveDownload(): void;
	runOnce(): Promise<void>;
	getActiveSignal(): AbortSignal | undefined;
}

export interface UpdateSchedulerDeps {
	readonly ctx: NshHostContext;
	readonly env: NodeJS.ProcessEnv;
	readonly platform: NodeJS.Platform;
	readonly checkUpdate: (signal: AbortSignal) => Promise<EvaluatedCheck>;
	readonly stageHotUpdate: (
		checked: EvaluatedCheck,
		signal: AbortSignal,
	) => Promise<{ readonly status: UpdateStatusSnapshot; readonly superseded: boolean }>;
	readonly getStatus: () => UpdateStatusSnapshot;
	readonly initialDelayMs?: number;
	readonly intervalMsOverride?: Partial<Record<UpdateCheckInterval, number | null>>;
	readonly backoffStepsMs?: readonly number[];
	readonly onDiagnostic?: (message: string) => void;
}

const schedulerRegistry = new WeakMap<NshHostContext, UpdateSchedulerHandle>();

export function registerUpdateScheduler(ctx: NshHostContext, handle: UpdateSchedulerHandle): void {
	schedulerRegistry.set(ctx, handle);
}

export function unregisterUpdateScheduler(ctx: NshHostContext): void {
	schedulerRegistry.delete(ctx);
}

const VALID_INTERVALS = new Set<UpdateCheckInterval>(["auto", "hours", "daily", "manual"]);

export function persistPreferencesPatch(slotsDir: string, rawPatch: unknown): HotSlotsState {
	if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
		throw new NshHostError("INVALID_ARGUMENT", "Preferences patch must be an object");
	}
	const patch = rawPatch as UpdatePreferencesPatch;
	if (patch.autoDownloadUpdates !== undefined && typeof patch.autoDownloadUpdates !== "boolean") {
		throw new NshHostError("INVALID_ARGUMENT", "autoDownloadUpdates must be a boolean");
	}
	if (patch.checkInterval !== undefined && !VALID_INTERVALS.has(patch.checkInterval)) {
		throw new NshHostError("INVALID_ARGUMENT", "checkInterval must be auto, hours, daily, or manual");
	}
	const prev = readHotSlotsState(slotsDir);
	const next: HotSlotsState = {
		...prev,
		...(patch.autoDownloadUpdates !== undefined ? { autoDownloadUpdates: patch.autoDownloadUpdates } : {}),
		...(patch.checkInterval !== undefined ? { checkInterval: patch.checkInterval } : {}),
	};
	writeHotSlotsStateAtomic(slotsDir, next);
	return next;
}

export function persistSkipVersion(slotsDir: string, rawInput: unknown): HotSlotsState {
	const input =
		rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? (rawInput as UpdateSkipInput) : {};
	const prev = readHotSlotsState(slotsDir);
	if (input.clear === true) {
		const cleared: HotSlotsState = {
			...prev,
			skippedVersion: null,
			skippedSeq: null,
			skippedAt: null,
		};
		writeHotSlotsStateAtomic(slotsDir, cleared);
		return cleared;
	}
	const targetVersion =
		typeof input.version === "string" && input.version.trim()
			? input.version.trim().replace(/^v/, "")
			: (prev.lastCheckResult?.latestVersion ?? prev.activeVersion ?? null);
	const targetSeq =
		typeof input.seq === "number" && Number.isSafeInteger(input.seq) && input.seq >= 0
			? input.seq
			: (prev.lastCheckResult?.latestSeq ?? prev.activeSeq ?? null);
	const next: HotSlotsState = {
		...prev,
		skippedVersion: targetVersion,
		skippedSeq: targetSeq,
		skippedAt: new Date().toISOString(),
	};
	writeHotSlotsStateAtomic(slotsDir, next);
	return next;
}

export function getUpdateScheduler(ctx: NshHostContext): UpdateSchedulerHandle | undefined {
	return schedulerRegistry.get(ctx);
}

export function buildUpdateStateChangedEvent(params: {
	readonly stage: UpdateLifecycleStage;
	readonly snapshot: UpdateStatusSnapshot;
	readonly activeSessionsCount: number;
	readonly notify: boolean;
	readonly superseded?: boolean;
}): UpdateStateChangedEvent {
	const { stage, snapshot, activeSessionsCount, notify, superseded } = params;
	const channel: UpdateChannel = snapshot.channel ?? "stable";
	const version = snapshot.stagedVersion ?? snapshot.lastResult?.latestVersion ?? snapshot.currentVersion;
	const seq = snapshot.stagedSeq ?? snapshot.lastResult?.latestSeq ?? snapshot.activeSeq ?? 0;
	const notesZh = snapshot.notesZh ?? snapshot.lastResult?.notesZh ?? snapshot.lastResult?.releaseNotes ?? "";
	const notesEn = snapshot.notesEn ?? snapshot.lastResult?.notesEn ?? snapshot.lastResult?.releaseNotes ?? "";
	const changelogMarkdown = snapshot.changelogMarkdown ?? (notesZh || notesEn);
	const changelogCount =
		snapshot.changelogEntries?.length ?? snapshot.lastResult?.changelogEntries?.length ?? 0;
	return {
		type: "update_state_changed",
		stage,
		channel,
		isRolling: channel === "rolling",
		version,
		seq,
		runningVersion: snapshot.runningVersion ?? snapshot.shellVersion,
		runningSeq: snapshot.runningSeq ?? 0,
		notesZh,
		notesEn,
		changelogMarkdown,
		changelogCount,
		activeSessionsCount,
		notify,
		...(superseded ? { superseded: true } : {}),
		snapshot: {
			...snapshot,
			stage,
			activeSessionsCount,
			...(superseded ? { superseded: true } : {}),
		},
	};
}

function shouldSkipWindowsLegacyUiBackground(
	checked: EvaluatedCheck,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): boolean {
	const manifest = checked.manifest;
	if (!manifest || platform !== "win32") return false;
	return Boolean(manifest.uiBundle && !manifest.uiPackage && !hasEmbeddedNshPkgTrust(env, platform));
}

function computeTargetKey(channel: UpdateChannel, version: string, seq: number): string {
	return `${channel}:${version}:${seq}`;
}

async function processCheckedUpdate(
	deps: UpdateSchedulerDeps,
	checked: EvaluatedCheck,
	signal: AbortSignal,
	notifiedRef: { key: string | null },
): Promise<void> {
	const slotsDir = resolveHotSlotsDir(deps.ctx.agentDir, deps.env);
	const state = readHotSlotsState(slotsDir);
	const channel: UpdateChannel = state.channel ?? "stable";
	const prefs = resolveUpdatePreferences(state);
	const { result } = checked;
	if (isUpdateSkipped(state, channel, result.latestVersion, result.latestSeq)) return;
	const emitStage = (
		stage: UpdateLifecycleStage,
		snapshot: UpdateStatusSnapshot,
		notify: boolean,
		superseded = false,
	) =>
		deps.ctx.emitEvent(
			buildUpdateStateChangedEvent({
				stage,
				snapshot,
				activeSessionsCount: countActiveRunningSessions(deps.ctx),
				notify,
				superseded,
			}),
		);
	const targetKey = computeTargetKey(channel, result.latestVersion, result.latestSeq ?? 0);
	if (result.shellUpgradeRequired || (result.updateAvailable && !result.hotUpdateAvailable)) {
		const notify = notifiedRef.key !== targetKey;
		notifiedRef.key = targetKey;
		emitStage("cold-update-available", deps.getStatus(), notify);
		return;
	}
	if (!result.verified || !result.hotUpdateAvailable || !checked.manifest) return;
	if (!prefs.autoDownloadUpdates || shouldSkipWindowsLegacyUiBackground(checked, deps.env, deps.platform)) {
		const notify = notifiedRef.key !== targetKey;
		notifiedRef.key = targetKey;
		emitStage("available", deps.getStatus(), notify);
		return;
	}
	const staged = await deps.stageHotUpdate(checked, signal);
	const stagedKey = computeTargetKey(
		channel,
		staged.status.stagedVersion ?? result.latestVersion,
		staged.status.stagedSeq ?? result.latestSeq ?? 0,
	);
	const notify = !staged.superseded && notifiedRef.key !== stagedKey;
	notifiedRef.key = stagedKey;
	emitStage("ready", staged.status, notify, staged.superseded);
}

export function createUpdateScheduler(deps: UpdateSchedulerDeps): UpdateSchedulerHandle {
	const initialDelayMs = Math.max(0, deps.initialDelayMs ?? INITIAL_AUTO_UPDATE_DELAY_MS);
	const backoffSteps = deps.backoffStepsMs ?? UPDATE_BACKOFF_MS;
	const notifiedRef: { key: string | null } = { key: null };
	let timer: ReturnType<typeof setTimeout> | null = null;
	let activeAbort: AbortController | null = null;
	let running = false;
	let stopped = false;
	let consecutiveFailures = 0;

	const clearTimer = () => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	};
	const readIntervalMs = (): number | null => {
		const slotsDir = resolveHotSlotsDir(deps.ctx.agentDir, deps.env);
		const prefs = resolveUpdatePreferences(readHotSlotsState(slotsDir));
		if (deps.intervalMsOverride && prefs.checkInterval in deps.intervalMsOverride) {
			return deps.intervalMsOverride[prefs.checkInterval] ?? null;
		}
		return UPDATE_CHECK_INTERVAL_MS[prefs.checkInterval];
	};
	const scheduleNext = (delayMs: number | null) => {
		clearTimer();
		if (stopped || delayMs === null) return;
		timer = setTimeout(() => {
			timer = null;
			void runOnce();
		}, delayMs);
		timer.unref?.();
	};
	const runOnce = async (): Promise<void> => {
		if (stopped || running || readIntervalMs() === null) return;
		running = true;
		const controller = new AbortController();
		activeAbort = controller;
		try {
			const checked = await deps.checkUpdate(controller.signal);
			if (stopped || controller.signal.aborted) return;
			await processCheckedUpdate(deps, checked, controller.signal, notifiedRef);
			consecutiveFailures = 0;
			scheduleNext(readIntervalMs());
		} catch (error) {
			if (!stopped && !controller.signal.aborted) {
				consecutiveFailures += 1;
				const idx = Math.min(consecutiveFailures - 1, backoffSteps.length - 1);
				deps.onDiagnostic?.(error instanceof Error ? error.message : String(error));
				scheduleNext(backoffSteps[idx] ?? 60 * 60_000);
			}
		} finally {
			if (activeAbort === controller) activeAbort = null;
			running = false;
		}
	};
	return {
		start: () => {
			if (!stopped && readIntervalMs() !== null) scheduleNext(initialDelayMs);
		},
		stop: () => {
			stopped = true;
			clearTimer();
			activeAbort?.abort();
			activeAbort = null;
		},
		reschedule: () => {
			if (stopped) return;
			consecutiveFailures = 0;
			scheduleNext(readIntervalMs());
		},
		abortActiveDownload: () => {
			activeAbort?.abort();
			activeAbort = null;
		},
		runOnce,
		getActiveSignal: () => activeAbort?.signal,
	};
}
