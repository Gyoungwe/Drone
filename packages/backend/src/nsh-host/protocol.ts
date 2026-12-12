import { type DroneEvent, NshHostError } from "./types";

export const PROTOCOL_VERSION = 1 as const;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const DEFAULT_HELLO_TIMEOUT_MS = 5_000;
export const EVENT_BUFFER_CAPACITY = 512;

export interface ClientInfo {
	readonly name?: string;
	readonly version?: string;
}

export interface HelloFrame {
	readonly type: "hello";
	readonly protocolVersion: typeof PROTOCOL_VERSION;
	readonly lastSeq?: number;
	readonly clientInfo?: ClientInfo;
}

export interface InvokeFrame {
	readonly type: "invoke";
	readonly id: string;
	readonly method: string;
	readonly args: unknown[];
}

export type HostCallResultFrame =
	| { readonly type: "host_call_result"; readonly id: string; readonly ok: true; readonly data: unknown }
	| {
			readonly type: "host_call_result";
			readonly id: string;
			readonly ok: false;
			readonly error: string;
			readonly code?: string;
	  };

export type ClientToHostFrame = HelloFrame | InvokeFrame | HostCallResultFrame;

export interface WelcomeFrame {
	readonly type: "welcome";
	readonly protocolVersion: typeof PROTOCOL_VERSION;
	readonly hostPid: number;
	readonly currentSeq: number;
}

export type ResultFrame =
	| { readonly type: "result"; readonly id: string; readonly ok: true; readonly data: unknown }
	| {
			readonly type: "result";
			readonly id: string;
			readonly ok: false;
			readonly error: string;
			readonly code?: string;
	  };

export interface EventFrame {
	readonly type: "event";
	readonly seq: number;
	readonly event: DroneEvent;
}

export interface ErrorFrame {
	readonly type: "error";
	readonly code: string;
	readonly error: string;
}

export interface HostCallFrame {
	readonly type: "host_call";
	readonly id: string;
	readonly method: string;
	readonly args: unknown[];
}

export type HostToClientFrame = WelcomeFrame | ResultFrame | EventFrame | ErrorFrame | HostCallFrame;

export type WireFrame = ClientToHostFrame | HostToClientFrame;

/** Encodes a frame as a single NDJSON line, enforcing the 8 MiB frame ceiling. */
export function encodeFrame(frame: WireFrame, maxBytes = MAX_FRAME_BYTES): string {
	const serialized = `${JSON.stringify(frame)}\n`;
	const limit = Math.min(MAX_FRAME_BYTES, maxBytes);
	if (Buffer.byteLength(serialized, "utf8") > limit) {
		throw new NshHostError("FRAME_TOO_LARGE", `Outbound frame exceeds ${limit} byte limit`);
	}
	return serialized;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates and narrows an incoming parsed JSON value to a `ClientToHostFrame`. */
export function parseClientFrame(rawLine: string): ClientToHostFrame {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawLine);
	} catch {
		throw new NshHostError("BAD_JSON", "Malformed JSON frame");
	}
	if (!isPlainObject(parsed) || typeof parsed.type !== "string") {
		throw new NshHostError("BAD_FRAME", "Frame must be an object with a string type");
	}
	if (parsed.type === "hello") {
		if (parsed.protocolVersion !== PROTOCOL_VERSION) {
			throw new NshHostError("BAD_FRAME", "Unsupported hello protocol version");
		}
		if (
			parsed.lastSeq !== undefined &&
			(typeof parsed.lastSeq !== "number" || !Number.isSafeInteger(parsed.lastSeq) || parsed.lastSeq < 0)
		) {
			throw new NshHostError("BAD_FRAME", "hello.lastSeq must be a non-negative integer");
		}
		const info = parsed.clientInfo;
		if (
			info !== undefined &&
			(!isPlainObject(info) ||
				(info.name !== undefined && typeof info.name !== "string") ||
				(info.version !== undefined && typeof info.version !== "string"))
		)
			throw new NshHostError("BAD_FRAME", "Invalid clientInfo");
		return {
			type: "hello",
			protocolVersion: parsed.protocolVersion,
			lastSeq: parsed.lastSeq,
			clientInfo: info,
		};
	}
	if (parsed.type === "invoke") {
		if (
			typeof parsed.id !== "string" ||
			!parsed.id ||
			parsed.id.length > 256 ||
			typeof parsed.method !== "string" ||
			parsed.method.length > 128 ||
			!parsed.method
		) {
			throw new NshHostError("BAD_FRAME", "invoke frame requires non-empty id and method");
		}
		if (!Array.isArray(parsed.args) || parsed.args.length > 16) {
			throw new NshHostError("BAD_FRAME", "invoke requires an array of at most 16 arguments");
		}
		return { type: "invoke", id: parsed.id, method: parsed.method, args: parsed.args };
	}
	if (parsed.type === "host_call_result") {
		if (
			typeof parsed.id !== "string" ||
			!parsed.id ||
			parsed.id.length > 256 ||
			typeof parsed.ok !== "boolean"
		) {
			throw new NshHostError("BAD_FRAME", "host_call_result requires id and boolean ok");
		}
		if (parsed.ok) return { type: "host_call_result", id: parsed.id, ok: true, data: parsed.data };
		if (typeof parsed.error !== "string") throw new NshHostError("BAD_FRAME", "Missing host error");
		return { type: "host_call_result", id: parsed.id, ok: false, error: parsed.error };
	}
	throw new NshHostError("BAD_FRAME", "Unsupported client frame type");
}

/**
 * Incremental NDJSON byte-stream decoder with strict single-frame byte ceiling
 * to prevent OOM from unbounded lines without a newline terminator.
 */
export class NdjsonFrameDecoder {
	private pending = Buffer.alloc(0);
	private readonly utf8 = new TextDecoder("utf-8", { fatal: true });
	private bufferedBytes = 0;

	constructor(private readonly maxBytes = MAX_FRAME_BYTES) {}

	/** Feeds a raw chunk and returns all complete non-empty lines decoded from it. */
	push(chunk: Buffer | string): string[] {
		const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
		const lines: string[] = [];
		let offset = 0;

		while (offset < buf.length) {
			const nlIndex = buf.indexOf(0x0a, offset);
			if (nlIndex === -1) {
				const tail = buf.subarray(offset);
				const size = this.bufferedBytes + tail.length;
				if (size >= this.maxBytes) {
					this.reset();
					throw new NshHostError("FRAME_TOO_LARGE", `Inbound frame exceeds ${this.maxBytes} byte limit`);
				}
				if (size > this.pending.length) {
					const next = Buffer.alloc(Math.min(this.maxBytes, Math.max(size, this.pending.length * 2)));
					this.pending.copy(next, 0, 0, this.bufferedBytes);
					this.pending = next;
				}
				tail.copy(this.pending, this.bufferedBytes);
				this.bufferedBytes = size;
				break;
			}

			const part = buf.subarray(offset, nlIndex);
			const lineBytes = this.bufferedBytes + part.length;
			if (lineBytes + 1 > this.maxBytes) {
				this.reset();
				throw new NshHostError("FRAME_TOO_LARGE", `Inbound frame exceeds ${this.maxBytes} byte limit`);
			}
			const fullBuf = this.bufferedBytes
				? Buffer.concat([this.pending.subarray(0, this.bufferedBytes), part], lineBytes)
				: part;
			this.reset();
			const trimmed = this.utf8.decode(fullBuf).trim();
			if (trimmed.length > 0) lines.push(trimmed);
			offset = nlIndex + 1;
		}
		return lines;
	}

	reset(): void {
		this.pending = Buffer.alloc(0);
		this.bufferedBytes = 0;
	}
}

/** Fixed-capacity circular buffer of sequenced `EventFrame` items for reconnect replay. */
export class EventRingBuffer {
	private readonly slots: Array<EventFrame | undefined>;
	private seq = 0;
	private count = 0;
	private head = 0;

	constructor(readonly capacity = EVENT_BUFFER_CAPACITY) {
		this.slots = new Array<EventFrame | undefined>(capacity);
	}

	push(event: DroneEvent, maxBytes = MAX_FRAME_BYTES): EventFrame {
		const frame: EventFrame = { type: "event", seq: this.seq + 1, event };
		encodeFrame(frame, maxBytes);
		this.seq = frame.seq;
		const writeIdx = (this.head + this.count) % this.capacity;
		this.slots[writeIdx] = frame;
		if (this.count < this.capacity) {
			this.count += 1;
		} else {
			this.head = (this.head + 1) % this.capacity;
		}
		return frame;
	}

	currentSeq(): number {
		return this.seq;
	}

	/** Returns all retained events whose `seq` is strictly greater than `lastSeq`. */
	since(lastSeq: number): EventFrame[] {
		if (lastSeq >= this.seq || this.count === 0) return [];
		const result: EventFrame[] = [];
		for (let i = 0; i < this.count; i += 1) {
			const item = this.slots[(this.head + i) % this.capacity];
			if (item && item.seq > lastSeq) result.push(item);
		}
		return result;
	}
}
