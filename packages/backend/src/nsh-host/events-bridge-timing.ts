import type { SessionEvent } from "@drone/shared";

export const TURN_TIMING_CUSTOM_TYPE = "drone:turn_timing";
const MAX_SEGMENT_MS = 10 * 60 * 1000;

export interface TurnTimingRecord {
	readonly firstTokenMs: number;
	readonly thinkingMs: number;
	readonly toolArgsMs: number;
	readonly outputMs: number;
	readonly ts: number;
}

type ActivePhase = "idle" | "thinking" | "tool_args" | "output";

interface SessionTimingState {
	turnStartedAt?: number;
	gotFirstToken: boolean;
	phase: ActivePhase;
	phaseStartedAt?: number;
	firstTokenMs: number;
	thinkingMs: number;
	toolArgsMs: number;
	outputMs: number;
}

const clampMs = (ms: number): number => {
	if (!Number.isFinite(ms) || ms <= 0) return 0;
	return Math.min(Math.round(ms), MAX_SEGMENT_MS);
};

function createState(): SessionTimingState {
	return {
		gotFirstToken: false,
		phase: "idle",
		firstTokenMs: 0,
		thinkingMs: 0,
		toolArgsMs: 0,
		outputMs: 0,
	};
}

function flushPhase(s: SessionTimingState, nowMs: number): void {
	if (s.phase === "idle" || s.phaseStartedAt === undefined) return;
	const delta = clampMs(nowMs - s.phaseStartedAt);
	if (s.phase === "thinking") s.thinkingMs += delta;
	else if (s.phase === "tool_args") s.toolArgsMs += delta;
	else if (s.phase === "output") s.outputMs += delta;
	s.phase = "idle";
	s.phaseStartedAt = undefined;
}

function enterPhase(s: SessionTimingState, phase: Exclude<ActivePhase, "idle">, nowMs: number): void {
	if (s.phase === phase) return;
	flushPhase(s, nowMs);
	s.phase = phase;
	s.phaseStartedAt = nowMs;
}

function handleMessageUpdate(s: SessionTimingState, deltaType: string, nowMs: number): void {
	const isTokenStart =
		deltaType === "thinking_start" ||
		deltaType === "thinking_delta" ||
		deltaType === "text_start" ||
		deltaType === "text_delta" ||
		deltaType === "toolcall_start" ||
		deltaType === "toolcall_delta";
	if (isTokenStart && !s.gotFirstToken) {
		if (s.turnStartedAt !== undefined) s.firstTokenMs += clampMs(nowMs - s.turnStartedAt);
		s.gotFirstToken = true;
	}
	if (deltaType === "thinking_start" || deltaType === "thinking_delta") {
		enterPhase(s, "thinking", nowMs);
	} else if (deltaType === "toolcall_start" || deltaType === "toolcall_delta") {
		enterPhase(s, "tool_args", nowMs);
	} else if (deltaType === "text_start" || deltaType === "text_delta") {
		enterPhase(s, "output", nowMs);
	} else if (deltaType === "thinking_end" || deltaType === "toolcall_end" || deltaType === "text_end") {
		flushPhase(s, nowMs);
	}
}

export class TurnTimingTracker {
	private readonly states = new Map<string, SessionTimingState>();
	private readonly now: () => number;

	constructor(now: () => number = () => Date.now()) {
		this.now = now;
	}

	private getOrCreate(sessionId: string): SessionTimingState {
		let s = this.states.get(sessionId);
		if (!s) {
			s = createState();
			this.states.set(sessionId, s);
		}
		return s;
	}

	observe(sessionId: string, event: SessionEvent): TurnTimingRecord | null {
		const t = this.now();
		if (event.type === "agent_start") {
			const s = this.getOrCreate(sessionId);
			if (s.turnStartedAt === undefined) {
				s.turnStartedAt = t;
				s.gotFirstToken = false;
			}
			return null;
		}
		if (event.type === "message_start" && event.message.role === "assistant") {
			const s = this.getOrCreate(sessionId);
			if (s.turnStartedAt === undefined) {
				s.turnStartedAt = t;
				s.gotFirstToken = false;
			}
			return null;
		}
		if (event.type === "message_update") {
			const s = this.getOrCreate(sessionId);
			handleMessageUpdate(s, event.assistantMessageEvent.type, t);
			return null;
		}
		if (event.type === "tool_execution_start") {
			const s = this.states.get(sessionId);
			if (s) flushPhase(s, t);
			return null;
		}
		if (event.type === "tool_execution_end") {
			const s = this.getOrCreate(sessionId);
			flushPhase(s, t);
			s.turnStartedAt = t;
			s.gotFirstToken = false;
			return null;
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			const s = this.states.get(sessionId);
			if (s) {
				flushPhase(s, t);
				s.turnStartedAt = undefined;
			}
			return null;
		}
		const willRetry = event.type === "agent_end" && Boolean((event as { willRetry?: boolean }).willRetry);
		if (willRetry) {
			const s = this.states.get(sessionId);
			if (s) {
				flushPhase(s, t);
				s.turnStartedAt = undefined;
				s.gotFirstToken = false;
			}
			return null;
		}
		if (event.type === "agent_end" || event.type === "agent_settled") {
			const s = this.states.get(sessionId);
			if (!s) return null;
			flushPhase(s, t);
			this.states.delete(sessionId);
			const total = s.firstTokenMs + s.thinkingMs + s.toolArgsMs + s.outputMs;
			if (total <= 0) return null;
			return {
				firstTokenMs: s.firstTokenMs,
				thinkingMs: s.thinkingMs,
				toolArgsMs: s.toolArgsMs,
				outputMs: s.outputMs,
				ts: t,
			};
		}
		return null;
	}

	clear(sessionId: string): void {
		this.states.delete(sessionId);
	}
}

export function persistTurnTiming(
	sessions:
		| { appendCustomEntry?: (sessionId: string, customType: string, data?: unknown) => void }
		| undefined,
	sessionId: string,
	timing: TurnTimingRecord | null,
): void {
	if (!timing || !sessions?.appendCustomEntry) return;
	try {
		sessions.appendCustomEntry(sessionId, TURN_TIMING_CUSTOM_TYPE, timing);
	} catch {
		// Best-effort telemetry persistence must never disrupt session settlement.
	}
}
