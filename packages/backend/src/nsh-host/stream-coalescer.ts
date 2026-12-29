import { MAX_FRAME_BYTES } from "./protocol";
import type { DroneEvent } from "./types";

export const DEFAULT_STREAM_COALESCE_WINDOW_MS = 16;
export const DEFAULT_STREAM_COALESCE_MAX_BYTES = 4096;

const MAX_TRACKED_KEYS = 64;

type PlainStreamDeltaEvent = Extract<DroneEvent, { type: "stream_delta" }>;

interface PendingDeltaBatch {
	readonly key: string;
	readonly sessionId: string;
	readonly messageId: string;
	readonly activeRunId?: string;
	readonly runStartedAt?: number;
	readonly parts: string[];
	bytes: number;
}

export interface StreamDeltaCoalescerOptions {
	readonly windowMs?: number;
	readonly maxBatchBytes?: number;
	readonly maxFrameBytes?: number;
	readonly now?: () => number;
	readonly onEmit: (event: DroneEvent) => void;
}

function isPlainTextDelta(event: DroneEvent): event is PlainStreamDeltaEvent {
	return event.type === "stream_delta" && event.done !== true && event.todos === undefined;
}

function utf8ByteLength(text: string): number {
	const len = text.length;
	if (len > 128) return Buffer.byteLength(text, "utf8");
	let bytes = 0;
	for (let i = 0; i < len; i += 1) {
		const code = text.charCodeAt(i);
		if (code < 0x80) bytes += 1;
		else if (code < 0x800) bytes += 2;
		else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				i += 1;
			} else bytes += 3;
		} else bytes += 3;
	}
	return bytes;
}

function streamKey(
	sessionId: string,
	messageId: string,
	activeRunId?: string,
	runStartedAt?: number,
): string {
	return `${sessionId}\0${messageId}\0${activeRunId ?? ""}\0${runStartedAt ?? ""}`;
}

/**
 * Coalesces adjacent plain-text `stream_delta` events for the same `(sessionId, messageId)`
 * before sequence assignment and NDJSON encoding:
 * - First chunk for an idle/new stream emits immediately (0ms TTFT).
 * - Subsequent adjacent chunks batch within `windowMs` (default 16ms) or `maxBatchBytes` (default 4 KiB).
 * - Any non-text event, different stream key, handshake, disconnect, or close synchronously flushes first.
 */
export class StreamDeltaCoalescer {
	private readonly windowMs: number;
	private readonly effectiveMaxBatchBytes: number;
	private readonly now: () => number;
	private readonly onEmit: (event: DroneEvent) => void;
	private pending: PendingDeltaBatch | null = null;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private readonly lastEmitAt = new Map<string, number>();

	constructor(options: StreamDeltaCoalescerOptions) {
		this.windowMs = Math.max(0, options.windowMs ?? DEFAULT_STREAM_COALESCE_WINDOW_MS);
		const maxFrameBytes = Math.min(MAX_FRAME_BYTES, options.maxFrameBytes ?? MAX_FRAME_BYTES);
		const configuredBatch = Math.max(1, options.maxBatchBytes ?? DEFAULT_STREAM_COALESCE_MAX_BYTES);
		this.effectiveMaxBatchBytes = Math.min(configuredBatch, Math.max(1, Math.floor(maxFrameBytes / 8)));
		this.now = options.now ?? (() => Date.now());
		this.onEmit = options.onEmit;
	}

	push(event: DroneEvent): void {
		if (this.windowMs === 0 || !isPlainTextDelta(event)) {
			if (event.type === "stream_delta" && (event as { readonly aborted?: boolean }).aborted === true) {
				this.dropSession(event.sessionId);
			}
			this.flush();
			if (event.type === "stream_delta" && event.done === true) {
				const prefix = `${event.sessionId}\0${event.messageId}\0`;
				for (const key of this.lastEmitAt.keys()) {
					if (key.startsWith(prefix)) this.lastEmitAt.delete(key);
				}
			}
			this.onEmit(event);
			return;
		}
		this.pushPlainDelta(event);
	}

	flush(): void {
		const batch = this.pending;
		if (!batch) return;
		this.pending = null;
		const delta = batch.parts.length === 1 ? (batch.parts[0] ?? "") : batch.parts.join("");
		this.onEmit({
			type: "stream_delta",
			sessionId: batch.sessionId,
			messageId: batch.messageId,
			delta,
			...(batch.activeRunId !== undefined ? { activeRunId: batch.activeRunId } : {}),
			...(batch.runStartedAt !== undefined ? { runStartedAt: batch.runStartedAt } : {}),
		});
		this.recordEmit(batch.key, this.now());
	}

	hasPending(): boolean {
		return this.pending !== null;
	}

	/** Synchronously drops buffered plain-text deltas for `sessionId` without emitting them (used on 0ms abort). */
	dropSession(sessionId: string): boolean {
		const prefix = `${sessionId}\0`;
		for (const key of this.lastEmitAt.keys()) {
			if (key.startsWith(prefix)) this.lastEmitAt.delete(key);
		}
		if (this.pending?.sessionId !== sessionId) return false;
		this.pending = null;
		this.clearTimer();
		return true;
	}

	dispose(): void {
		try {
			this.flush();
		} finally {
			this.clearTimer();
			this.pending = null;
			this.lastEmitAt.clear();
		}
	}

	private pushPlainDelta(event: PlainStreamDeltaEvent): void {
		const key = streamKey(event.sessionId, event.messageId, event.activeRunId, event.runStartedAt);
		const deltaBytes = utf8ByteLength(event.delta);
		if (this.pending && this.pending.key !== key) {
			this.flush();
		}
		if (!this.pending) {
			const ts = this.now();
			const lastTs = this.lastEmitAt.get(key);
			if (lastTs === undefined || ts - lastTs >= this.windowMs || deltaBytes >= this.effectiveMaxBatchBytes) {
				this.onEmit(event);
				this.recordEmit(key, ts);
				return;
			}
			this.startBatch(key, event, deltaBytes);
			return;
		}
		if (this.pending.bytes + deltaBytes > this.effectiveMaxBatchBytes) {
			this.flush();
			if (deltaBytes >= this.effectiveMaxBatchBytes) {
				this.onEmit(event);
				this.recordEmit(key, this.now());
				return;
			}
			this.startBatch(key, event, deltaBytes);
			return;
		}
		this.pending.parts.push(event.delta);
		this.pending.bytes += deltaBytes;
		if (this.pending.bytes >= this.effectiveMaxBatchBytes) {
			this.flush();
		}
	}

	private startBatch(key: string, event: PlainStreamDeltaEvent, deltaBytes: number): void {
		this.pending = {
			key,
			sessionId: event.sessionId,
			messageId: event.messageId,
			...(event.activeRunId !== undefined ? { activeRunId: event.activeRunId } : {}),
			...(event.runStartedAt !== undefined ? { runStartedAt: event.runStartedAt } : {}),
			parts: [event.delta],
			bytes: deltaBytes,
		};
		this.scheduleTimer();
	}

	private scheduleTimer(): void {
		if (this.timer !== null) return;
		const timer = setTimeout(() => {
			this.timer = null;
			this.flush();
		}, this.windowMs);
		timer.unref?.();
		this.timer = timer;
	}

	private clearTimer(): void {
		if (this.timer === null) return;
		clearTimeout(this.timer);
		this.timer = null;
	}

	private recordEmit(key: string, ts: number): void {
		this.lastEmitAt.delete(key);
		this.lastEmitAt.set(key, ts);
		if (this.lastEmitAt.size > MAX_TRACKED_KEYS) {
			const oldest = this.lastEmitAt.keys().next().value;
			if (oldest !== undefined) this.lastEmitAt.delete(oldest);
		}
	}
}
