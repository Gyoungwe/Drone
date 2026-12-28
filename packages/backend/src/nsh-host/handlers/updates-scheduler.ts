import type {
	UpdateChannel,
	UpdateCheckInterval,
	UpdateLifecycleStage,
	UpdatePreferencesPatch,
	UpdateSkipInput,
	UpdateStateChangedEvent,
	UpdateStatusSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { compareSemver } from "../nsh-updater";
import { hasEmbeddedNshPkgTrust } from "../nsh-updater-nshpkg";
import {
	type HotSlotsState,
	readHotSlotsState,
	resolveHotSlotsDir,
	writeHotSlotsStateAtomic,
} from "../nsh-updater-slots";
import { isUpdateSkipped, resolveUpdatePreferences } from "../nsh-updater-staged";
import { type NshHostContext, NshHostError } from "../types";
import { sanitizeChangelogMarkdown } from "./updates-changelog";
import type { EvaluatedCheck } from "./updates-hot";
import { countActiveRunningSessions } from "./updates-interrupted";
import { firstNonEmpty } from "./updates-policy";

export const INITIAL_AUTO_UPDATE_DELAY_MS = 15_000;
export const UPDATE_CHECK_INTERVAL_MS: Readonly<Record<UpdateCheckInterval, number | null>> = {
	auto: 30 * 60_000,
	hours: 4 * 60 * 60_000,
	daily: 24 * 60 * 60_000,
	manual: null,
};
export const UPDATE_BACKOFF_MS: readonly number[] = [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];
const VALID_INTERVALS = new Set<UpdateCheckInterval>(["auto", "hours", "daily", "manual"]);
const PREF_ALLOWED_KEYS = new Set(["autoDownloadUpdates", "checkInterval"]);
const SKIP_ALLOWED_KEYS = new Set(["version", "seq", "clear"]);
const MAX_VERSION_LEN = 64;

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

export function getUpdateScheduler(ctx: NshHostContext): UpdateSchedulerHandle | undefined {
	return schedulerRegistry.get(ctx);
}

function assertStrictPlainObject(
	raw: unknown,
	allowedKeys: ReadonlySet<string>,
	label: string,
): Record<string, unknown> {
	if (
		!raw ||
		typeof raw !== "object" ||
		Array.isArray(raw) ||
		Object.getPrototypeOf(raw) !== Object.prototype
	) {
		throw new NshHostError("INVALID_ARGUMENT", `${label} must be a plain object`);
	}
	if (Object.getOwnPropertySymbols(raw).length > 0) {
		throw new NshHostError("INVALID_ARGUMENT", `${label} must not contain symbol keys`);
	}
	for (const key of Object.keys(raw)) {
		if (!allowedKeys.has(key)) {
			throw new NshHostError("INVALID_ARGUMENT", `Unknown ${label} key: ${key}`);
		}
	}
	return raw as Record<string, unknown>;
}

export function persistPreferencesPatch(slotsDir: string, rawPatch: unknown): HotSlotsState {
	const patch = assertStrictPlainObject(
		rawPatch,
		PREF_ALLOWED_KEYS,
		"preferences patch",
	) as UpdatePreferencesPatch;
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

function validateSkipVersionValue(rawVersion: unknown, prev: HotSlotsState): string | null {
	if (rawVersion === undefined) return prev.lastCheckResult?.latestVersion ?? prev.activeVersion ?? null;
	if (rawVersion === null) return null;
	if (typeof rawVersion !== "string") {
		throw new NshHostError("INVALID_ARGUMENT", "skipVersion.version must be a string or null");
	}
	const clean = rawVersion.trim().replace(/^v/, "");
	let hasBadChar = false;
	for (let i = 0; i < clean.length; i += 1) {
		const code = clean.charCodeAt(i);
		if (code <= 0x20 || code === 0x7f) {
			hasBadChar = true;
			break;
		}
	}
	if (!clean || clean.length > MAX_VERSION_LEN || hasBadChar) {
		throw new NshHostError("INVALID_ARGUMENT", "skipVersion.version must be a valid semver string");
	}
	compareSemver(clean, "0.0.0");
	if (prev.lastCheckResult?.latestVersion && compareSemver(clean, prev.lastCheckResult.latestVersion) > 0) {
		throw new NshHostError("INVALID_ARGUMENT", "Cannot skip a future version newer than latestVersion");
	}
	return clean;
}

function validateSkipSeqValue(rawSeq: unknown, prev: HotSlotsState): number | null {
	if (rawSeq === undefined) return prev.lastCheckResult?.latestSeq ?? prev.activeSeq ?? null;
	if (rawSeq === null) return null;
	if (typeof rawSeq !== "number" || !Number.isSafeInteger(rawSeq) || rawSeq < 0) {
		throw new NshHostError("INVALID_ARGUMENT", "skipVersion.seq must be a non-negative integer or null");
	}
	const knownMaxSeq = prev.lastCheckResult?.latestSeq;
	if (typeof knownMaxSeq === "number" && knownMaxSeq > 0 && rawSeq > knownMaxSeq) {
		throw new NshHostError("INVALID_ARGUMENT", "Cannot skip a future seq newer than latestSeq");
	}
	return rawSeq;
}

export function persistSkipVersion(slotsDir: string, rawInput: unknown): HotSlotsState {
	const input =
		rawInput === undefined
			? ({} as UpdateSkipInput)
			: (assertStrictPlainObject(rawInput, SKIP_ALLOWED_KEYS, "skipVersion input") as UpdateSkipInput);
	if (input.clear !== undefined && typeof input.clear !== "boolean") {
		throw new NshHostError("INVALID_ARGUMENT", "skipVersion.clear must be a boolean");
	}
	const prev = readHotSlotsState(slotsDir);
	if (input.clear === true) {
		const cleared: HotSlotsState = { ...prev, skippedVersion: null, skippedSeq: null, skippedAt: null };
		writeHotSlotsStateAtomic(slotsDir, cleared);
		return cleared;
	}
	const next: HotSlotsState = {
		...prev,
		skippedVersion: validateSkipVersionValue(input.version, prev),
		skippedSeq: validateSkipSeqValue(input.seq, prev),
		skippedAt: new Date().toISOString(),
	};
	writeHotSlotsStateAtomic(slotsDir, next);
	return next;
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
	const useStaged = Boolean(snapshot.stagedSlot) && stage !== "cold-update-available";
	const version =
		(useStaged ? snapshot.stagedVersion : null) ??
		snapshot.lastResult?.latestVersion ??
		snapshot.currentVersion;
	const seq =
		(useStaged && snapshot.stagedSeq ? snapshot.stagedSeq : null) ??
		snapshot.lastResult?.latestSeq ??
		snapshot.activeSeq ??
		0;
	const fallback = sanitizeChangelogMarkdown(snapshot.lastResult?.releaseNotes ?? "");
	const notesZh = firstNonEmpty(snapshot.notesZh, snapshot.lastResult?.notesZh, fallback);
	const notesEn = firstNonEmpty(snapshot.notesEn, snapshot.lastResult?.notesEn, fallback);
	const changelogMarkdown = firstNonEmpty(snapshot.changelogMarkdown, notesZh, notesEn);
	const changelogCount =
		(snapshot.changelogEntries?.length ? snapshot.changelogEntries.length : undefined) ??
		snapshot.lastResult?.changelogEntries?.length ??
		0;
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
		snapshot: { ...snapshot, stage, activeSessionsCount, ...(superseded ? { superseded: true } : {}) },
	};
}

/**
 * Returns true on Windows when a manifest carries legacy `uiBundle` and cannot use the safe
 * atomic `updates/next.nshpkg` path (either `uiPackage` is absent OR shell lacks embedded trust).
 */
export function shouldSkipWindowsLegacyUiBackground(
	checked: EvaluatedCheck,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): boolean {
	const manifest = checked.manifest;
	if (!manifest || platform !== "win32") return false;
	return Boolean(manifest.uiBundle && (!manifest.uiPackage || !hasEmbeddedNshPkgTrust(env, platform)));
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

function resolveConfiguredIntervalMs(deps: UpdateSchedulerDeps): number | null {
	const slotsDir = resolveHotSlotsDir(deps.ctx.agentDir, deps.env);
	const prefs = resolveUpdatePreferences(readHotSlotsState(slotsDir));
	if (deps.intervalMsOverride && prefs.checkInterval in deps.intervalMsOverride) {
		return deps.intervalMsOverride[prefs.checkInterval] ?? null;
	}
	return UPDATE_CHECK_INTERVAL_MS[prefs.checkInterval];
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

	const scheduleNext = (delayMs: number | null) => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
		if (stopped || delayMs === null) return;
		timer = setTimeout(() => {
			timer = null;
			void runOnce();
		}, delayMs);
		timer.unref?.();
	};
	const runOnce = async (): Promise<void> => {
		if (stopped || running || resolveConfiguredIntervalMs(deps) === null) return;
		running = true;
		const controller = new AbortController();
		activeAbort = controller;
		try {
			const checked = await deps.checkUpdate(controller.signal);
			if (stopped || controller.signal.aborted) return;
			await processCheckedUpdate(deps, checked, controller.signal, notifiedRef);
			consecutiveFailures = 0;
			scheduleNext(resolveConfiguredIntervalMs(deps));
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
			if (!stopped && resolveConfiguredIntervalMs(deps) !== null) scheduleNext(initialDelayMs);
		},
		stop: () => {
			stopped = true;
			if (timer !== null) clearTimeout(timer);
			timer = null;
			activeAbort?.abort();
			activeAbort = null;
		},
		reschedule: () => {
			if (stopped) return;
			consecutiveFailures = 0;
			scheduleNext(resolveConfiguredIntervalMs(deps));
		},
		abortActiveDownload: () => {
			activeAbort?.abort();
			activeAbort = null;
		},
		runOnce,
		getActiveSignal: () => activeAbort?.signal,
	};
}
