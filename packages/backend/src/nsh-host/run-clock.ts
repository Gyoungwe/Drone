import { randomUUID } from "node:crypto";

export interface RunClockSnapshot {
	readonly activeRunId: string;
	readonly runStartedAt: number;
}

export interface RunClockObservation {
	readonly clock?: RunClockSnapshot;
	readonly stale: boolean;
}

export type RunClockSignal = {
	readonly type: string;
	readonly message?: unknown;
	readonly willRetry?: boolean;
	readonly activeRunId?: string;
	readonly runStartedAt?: number;
	readonly timestamp?: number;
	readonly aborted?: boolean;
};

function isStartEvent(event: RunClockSignal): boolean {
	if (event.type === "agent_start") return true;
	return (
		event.type === "message_start" &&
		typeof event.message === "object" &&
		event.message !== null &&
		"role" in event.message &&
		event.message.role === "assistant"
	);
}

function isTerminalEvent(event: RunClockSignal): boolean {
	return (
		event.type === "agent_end" ||
		event.type === "agent_settled" ||
		event.type === "abort" ||
		event.type === "error"
	);
}

function matchesActiveRun(current: RunClockSnapshot | undefined, event: RunClockSignal): boolean {
	if (event.activeRunId && event.activeRunId !== current?.activeRunId) return false;
	if (event.runStartedAt !== undefined && current && event.runStartedAt !== current.runStartedAt) {
		return false;
	}
	if (event.timestamp !== undefined && current && event.timestamp < current.runStartedAt) return false;
	return true;
}

/** Tracks stable per-session parent run start timestamps (`runStartedAt`) and `activeRunId`. */
export class RunClock {
	private readonly runs = new Map<string, RunClockSnapshot>();
	private readonly pendingSettles = new Map<string, number>();

	get(sessionId: string): RunClockSnapshot | undefined {
		return this.runs.get(sessionId);
	}

	clear(sessionId: string): void {
		this.runs.delete(sessionId);
		this.pendingSettles.delete(sessionId);
	}

	observe(sessionId: string, event: RunClockSignal, now = Date.now()): RunClockObservation {
		const current = this.runs.get(sessionId);
		if (isStartEvent(event)) {
			if (current) return { clock: current, stale: false };
			const started: RunClockSnapshot = { activeRunId: randomUUID(), runStartedAt: now };
			this.runs.set(sessionId, started);
			return { clock: started, stale: false };
		}
		if (event.type === "agent_settled" && !event.activeRunId) {
			const pending = this.pendingSettles.get(sessionId) ?? 0;
			if (pending > 0) {
				if (pending <= 1) this.pendingSettles.delete(sessionId);
				else this.pendingSettles.set(sessionId, pending - 1);
				// A new run already started before the prior run's agent_settled arrived: ignore stale settle.
				if (current) return { stale: true };
				return { stale: false };
			}
		}
		if (isTerminalEvent(event)) {
			if (!matchesActiveRun(current, event)) return { stale: true };
			if (event.type === "agent_end" && event.willRetry) return { clock: current, stale: false };
			if (current) {
				this.runs.delete(sessionId);
				if (event.type === "agent_end") {
					this.pendingSettles.set(sessionId, (this.pendingSettles.get(sessionId) ?? 0) + 1);
				}
			}
			return { clock: current, stale: false };
		}
		return { clock: current, stale: false };
	}
}

const clocks = new WeakMap<object, RunClock>();

export function runClock(owner: object): RunClock {
	let clock = clocks.get(owner);
	if (!clock) {
		clock = new RunClock();
		clocks.set(owner, clock);
	}
	return clock;
}

export function streamClock(event: object): Partial<RunClockSnapshot> {
	if (
		"activeRunId" in event &&
		typeof event.activeRunId === "string" &&
		"runStartedAt" in event &&
		typeof event.runStartedAt === "number" &&
		Number.isFinite(event.runStartedAt)
	) {
		return { activeRunId: event.activeRunId, runStartedAt: event.runStartedAt };
	}
	return {};
}

export function projectActiveRuntime(
	owner: object,
	entries: readonly {
		readonly session: {
			readonly sessionId: string;
			readonly isStreaming: boolean;
			readonly isCompacting: boolean;
		};
	}[],
) {
	const clock = runClock(owner);
	return entries.map(({ session }) => {
		const timing = clock.get(session.sessionId);
		return {
			sessionId: session.sessionId,
			...timing,
			streaming: session.isStreaming || Boolean(timing),
			compacting: session.isCompacting,
		};
	});
}

export function runningClockMap<
	T extends { sessionId: string; streaming: boolean; activeRunId?: string; runStartedAt?: number },
>(active: readonly T[]): Map<string, T> {
	return new Map(active.filter((r) => r.streaming).map((r) => [r.sessionId, r]));
}
