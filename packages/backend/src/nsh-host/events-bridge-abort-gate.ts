import type { DroneEvent } from "./types";

export type AbortedStreamDeltaEvent = Extract<DroneEvent, { type: "stream_delta" }> & {
	readonly aborted: true;
};

type AbortStartedListener = (sessionId: string) => void;
const abortStartedListeners = new Set<AbortStartedListener>();

/** Notifies active event bridges synchronously (0ms) that a session abort started. */
export function notifySessionAbortStarted(sessionId: string): void {
	if (!sessionId) return;
	for (const listener of abortStartedListeners) {
		try {
			listener(sessionId);
		} catch {
			// Isolate individual bridge listeners during abort fan-out.
		}
	}
}

/** Subscribes to synchronous 0ms session abort notifications. */
export function onSessionAbortStarted(listener: AbortStartedListener): () => void {
	abortStartedListeners.add(listener);
	return () => {
		abortStartedListeners.delete(listener);
	};
}

/** Builds the immediate terminal stream frame emitted at 0ms on session abort. */
export function createAbortedTerminalDelta(sessionId: string, messageId: string): AbortedStreamDeltaEvent {
	return { type: "stream_delta", sessionId, messageId, delta: "", done: true, aborted: true };
}

/**
 * Per-session dirty-frame suppression gate for `events-bridge`.
 * Enters `aborting` state at 0ms on `sessions.abort`, bumps `abortedEpoch`, blocks stale
 * `stream_delta` / `tool_stage(running)` / heartbeat frames, and clears on `agent_start` or `reset`.
 */
const MAX_TRACKED_ABORT_SESSIONS = 512;

export class EventsBridgeAbortGate {
	private readonly states = new Map<string, { aborting: boolean; epoch: number }>();

	private setState(sessionId: string, state: { aborting: boolean; epoch: number }): void {
		this.states.delete(sessionId);
		this.states.set(sessionId, state);
		if (this.states.size <= MAX_TRACKED_ABORT_SESSIONS) return;
		for (const [key, entry] of this.states) {
			if (!entry.aborting) {
				this.states.delete(key);
				return;
			}
		}
		const oldest = this.states.keys().next().value;
		if (oldest !== undefined) this.states.delete(oldest);
	}

	beginAbort(sessionId: string): { readonly epoch: number; readonly entered: boolean } {
		const prev = this.states.get(sessionId);
		const epoch = (prev?.epoch ?? 0) + 1;
		const entered = prev?.aborting !== true;
		this.setState(sessionId, { aborting: true, epoch });
		return { epoch, entered };
	}

	isAborting(sessionId: string): boolean {
		return this.states.get(sessionId)?.aborting === true;
	}

	abortedEpoch(sessionId: string): number {
		return this.states.get(sessionId)?.epoch ?? 0;
	}

	reset(sessionId: string): void {
		const prev = this.states.get(sessionId);
		if (prev) this.setState(sessionId, { aborting: false, epoch: prev.epoch });
	}

	clear(sessionId: string): void {
		this.states.delete(sessionId);
	}

	clearAll(): void {
		this.states.clear();
	}

	shouldSuppressSessionEvent(sessionId: string, eventType: string): boolean {
		if (eventType === "agent_start") {
			this.reset(sessionId);
			return false;
		}
		return this.isAborting(sessionId);
	}

	shouldSuppressDroneEvent(event: DroneEvent): boolean {
		if (event.type === "stream_delta") {
			const aborted = (event as { readonly aborted?: boolean }).aborted === true;
			return !aborted && this.isAborting(event.sessionId);
		}
		if (event.type === "tool_stage") return event.phase === "running" && this.isAborting(event.sessionId);
		if (event.type === "subagent_handoff") return this.isAborting(event.sessionId);
		return false;
	}
}
