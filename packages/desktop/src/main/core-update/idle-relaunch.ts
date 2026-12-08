const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_MIN_IDLE_SECONDS = 30;
const DEFAULT_GRACE_PERIOD_MS = 30_000;

export interface IdleRelaunchDeps {
	readonly isEnabled: () => boolean;
	readonly isBusy: () => boolean;
	readonly getSystemIdleSeconds: () => number;
	readonly relaunchAndQuit: () => void;
	readonly nowMs?: () => number;
	readonly pollIntervalMs?: number;
	readonly minIdleSeconds?: number;
	readonly gracePeriodMs?: number;
	readonly onLog?: (message: string, details?: Record<string, unknown>) => void;
}

export interface IdleRelaunchController {
	arm(version: string): void;
	disarm(): void;
	isArmed(): boolean;
	getPendingVersion(): string | null;
	tick(): boolean;
}

function safeBool(fn: () => boolean, fallback: boolean): boolean {
	try {
		return Boolean(fn());
	} catch {
		return fallback;
	}
}

function safeIdleSeconds(fn: () => number): number {
	try {
		const idle = fn();
		return Number.isFinite(idle) && idle >= 0 ? idle : 0;
	} catch {
		return 0;
	}
}

/**
 * Monitors app busyness and OS idle time after a verified core-update slot has been staged.
 * Triggers `relaunchAndQuit()` at most once when the user preference is enabled, the grace
 * period has elapsed, no active work is in progress, and the OS reports sufficient idle time.
 */
export function createIdleRelaunchController(deps: IdleRelaunchDeps): IdleRelaunchController {
	const nowMs = deps.nowMs ?? Date.now;
	const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const minIdleSeconds = deps.minIdleSeconds ?? DEFAULT_MIN_IDLE_SECONDS;
	const gracePeriodMs = deps.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;

	const state: {
		pendingVersion: string | null;
		armedAtMs: number;
		triggered: boolean;
		timer: ReturnType<typeof setInterval> | null;
	} = { pendingVersion: null, armedAtMs: 0, triggered: false, timer: null };

	const stopTimer = (): void => {
		if (state.timer !== null) {
			clearInterval(state.timer);
			state.timer = null;
		}
	};

	const tick = (): boolean => {
		if (!state.pendingVersion || state.triggered) return false;
		if (!safeBool(deps.isEnabled, false)) return false;
		if (nowMs() - state.armedAtMs < gracePeriodMs) return false;
		if (safeBool(deps.isBusy, true)) return false;
		const idleSeconds = safeIdleSeconds(deps.getSystemIdleSeconds);
		if (idleSeconds < minIdleSeconds) return false;
		state.triggered = true;
		stopTimer();
		deps.onLog?.("idle auto-relaunch triggered for staged core update", {
			version: state.pendingVersion,
			idleSeconds,
		});
		deps.relaunchAndQuit();
		return true;
	};

	return {
		arm(version: string): void {
			if (state.triggered) return;
			state.pendingVersion = version;
			state.armedAtMs = nowMs();
			if (state.timer === null) {
				state.timer = setInterval(() => tick(), pollIntervalMs);
				if (typeof state.timer.unref === "function") state.timer.unref();
			}
			deps.onLog?.("idle auto-relaunch armed", { version, pollIntervalMs, minIdleSeconds, gracePeriodMs });
		},
		disarm(): void {
			stopTimer();
			state.pendingVersion = null;
			state.armedAtMs = 0;
		},
		isArmed: () => state.pendingVersion !== null && !state.triggered,
		getPendingVersion: () => state.pendingVersion,
		tick,
	};
}
