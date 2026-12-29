import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { notifySessionAbortStarted, onSessionAbortStarted } from "./events-bridge-abort-gate";
import { sanitizeErrorMessage } from "./hardening";
import {
	type ClientToHostFrame,
	DEFAULT_HELLO_TIMEOUT_MS,
	EVENT_BUFFER_CAPACITY,
	EventRingBuffer,
	encodeFrame,
	type HostCallResultFrame,
	type HostToClientFrame,
	type InvokeFrame,
	MAX_FRAME_BYTES,
	NdjsonFrameDecoder,
	PROTOCOL_VERSION,
	parseClientFrame,
} from "./protocol";
import { StreamDeltaCoalescer } from "./stream-coalescer";
import { type DroneEvent, NshHostError } from "./types";

const MISSING_BUNDLED_PKG_RE =
	/(?:Cannot find (?:package|module)\s+['"](@gyoungwe\/pi-[a-z0-9-]+)(?:\/[^'"]*)?['"]|\b((?:@gyoungwe\/)?pi-[a-z0-9-]+)\s+is not installed\b)/iu;

/** Control-plane RPC methods exempt from the normal in-flight concurrency cap (bounded separately). */
const HIGH_PRIORITY_RPC_METHODS = new Set(["sessions.abort", "ops.approveAction"]);
const MAX_NORMAL_IN_FLIGHT = 64;
const MAX_HIGH_PRIORITY_IN_FLIGHT = 32;

function missingExtensionError(error: unknown): NshHostError | null {
	try {
		if (error instanceof NshHostError) return null;
		const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
		const match = MISSING_BUNDLED_PKG_RE.exec(raw);
		const pkg = match?.[1] ?? match?.[2];
		if (!pkg) return null;
		const fullName = pkg.startsWith("@gyoungwe/") ? pkg : `@gyoungwe/${pkg}`;
		return new NshHostError("SERVICE_UNAVAILABLE", `Bundled extension ${fullName} is not installed`);
	} catch {
		return null;
	}
}

function logUnhandledRpcError(method: string, error: unknown): void {
	try {
		const rawName =
			error instanceof Error && typeof error.name === "string" && error.name ? error.name : "Error";
		const name = sanitizeErrorMessage(rawName);
		const msg = sanitizeErrorMessage(error);
		const stack =
			error instanceof Error && typeof error.stack === "string"
				? error.stack
						.split(/\r?\n/u)
						.slice(1, 6)
						.map((line) => sanitizeErrorMessage(line.trim()))
						.filter(Boolean)
						.join("\n  ")
				: "";
		const line = `[nsh-host] unhandled RPC error (${method}): ${name}: ${msg}`;
		console.error(stack ? `${line}\n  ${stack}` : line);
	} catch {
		console.error(`[nsh-host] unhandled RPC error (${method}): [unserializable error]`);
	}
}

export interface NshPipeServerOptions {
	readonly onInvoke: (method: string, args: unknown[]) => Promise<unknown>;
	readonly helloTimeoutMs?: number;
	readonly maxFrameBytes?: number;
	readonly eventBufferCapacity?: number;
	readonly streamCoalesceWindowMs?: number;
	readonly streamCoalesceMaxBytes?: number;
}

interface PendingHostCall {
	readonly peer: ActivePeer;
	readonly resolve: (value: unknown) => void;
	readonly reject: (reason: Error) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

interface ActivePeer {
	ready: boolean;
	closed: boolean;
	send(frame: HostToClientFrame): void;
	sendEncoded(encoded: string): void;
	close(): void;
}

export class NshPipeServer {
	private readonly onInvoke: (method: string, args: unknown[]) => Promise<unknown>;
	private readonly helloTimeoutMs: number;
	private readonly maxFrameBytes: number;
	private readonly eventBuffer: EventRingBuffer;
	private readonly coalescer: StreamDeltaCoalescer;
	private inFlight = 0;
	private highPriorityInFlight = 0;
	private readonly unsubAbortStarted: () => void;
	private readonly peers = new Set<ActivePeer>();
	private readonly pendingHostCalls = new Map<string, PendingHostCall>();

	private closed = false;

	constructor(options: NshPipeServerOptions) {
		this.onInvoke = options.onInvoke;
		this.helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
		this.maxFrameBytes = Math.min(MAX_FRAME_BYTES, options.maxFrameBytes ?? MAX_FRAME_BYTES);
		this.eventBuffer = new EventRingBuffer(options.eventBufferCapacity ?? EVENT_BUFFER_CAPACITY);
		this.coalescer = new StreamDeltaCoalescer({
			windowMs: options.streamCoalesceWindowMs,
			maxBatchBytes: options.streamCoalesceMaxBytes,
			maxFrameBytes: this.maxFrameBytes,
			onEmit: (event) => this.emitImmediate(event),
		});
		this.unsubAbortStarted = onSessionAbortStarted((sessionId) => {
			this.coalescer.dropSession(sessionId);
		});
	}

	/** Attaches the NDJSON pipe protocol directly to a stdio stream pair. */
	attachStdio(input: Readable, output: Writable, onDisconnect?: () => void): () => void {
		if (this.closed) throw new NshHostError("HOST_CLOSED", "NSH host shut down");
		return this.attachStreams(input, output, onDisconnect);
	}

	/** Coalesces adjacent plain-text deltas, encodes once, retains in the ring buffer, and broadcasts. */
	emitEvent(event: DroneEvent): void {
		this.coalescer.push(event);
	}

	/** Synchronously flushes any buffered plain-text delta into the ring buffer and ready peers. */
	flushEvents(): void {
		this.coalescer.flush();
	}

	/** Synchronously discards buffered plain-text deltas for an aborting session without emitting them. */
	dropSessionEvents(sessionId: string): boolean {
		return this.coalescer.dropSession(sessionId);
	}

	currentSeq(): number {
		return this.eventBuffer.currentSeq();
	}

	private emitImmediate(event: DroneEvent): void {
		const entry = this.eventBuffer.pushEncoded(event, this.maxFrameBytes);
		for (const peer of this.peers) {
			if (peer.ready && !peer.closed) peer.sendEncoded(entry.encoded);
		}
	}

	/**
	 * Reverse OS capability hook (`host_call`) for Rust `nshm` shell (e.g. `os.renderPdfPages`,
	 * `os.resolveProxy`). Fails closed when no ready shell peer is connected.
	 */
	callHost(method: string, args: unknown[] = [], timeoutMs = 15_000): Promise<unknown> {
		const peer = this.findReadyPeer();
		if (!peer) {
			return Promise.reject(
				new NshHostError("HOST_UNAVAILABLE", `No ready host shell available for ${method}`),
			);
		}
		const id = `hc_${randomUUID()}`;
		return new Promise<unknown>((resolveCall, rejectCall) => {
			const timer = setTimeout(() => {
				this.pendingHostCalls.delete(id);
				rejectCall(new NshHostError("HOST_CALL_TIMEOUT", `Host call ${method} timed out`));
			}, timeoutMs);
			timer.unref();
			this.pendingHostCalls.set(id, { peer, resolve: resolveCall, reject: rejectCall, timer });
			peer.send({ type: "host_call", id, method, args });
		});
	}

	/** Idempotently closes all peers and rejects pending host calls. */
	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.unsubAbortStarted();
		this.coalescer.dispose();
		for (const [id, pending] of this.pendingHostCalls) {
			clearTimeout(pending.timer);
			pending.reject(new NshHostError("HOST_CLOSED", "NSH host shut down"));
			this.pendingHostCalls.delete(id);
		}
		for (const peer of [...this.peers]) {
			peer.close();
		}
		this.peers.clear();
	}

	private findReadyPeer(): ActivePeer | undefined {
		for (const peer of this.peers) {
			if (peer.ready && !peer.closed) return peer;
		}
		return undefined;
	}

	private writePeerFrame(peer: ActivePeer, output: Writable, frame: HostToClientFrame): void {
		if (peer.closed) return;
		const rethrow = frame.type === "result" && frame.ok;
		let serialized: string;
		try {
			serialized = encodeFrame(frame, this.maxFrameBytes);
		} catch (error) {
			if (rethrow) throw error;
			peer.close();
			return;
		}
		this.writePeerSerialized(peer, output, serialized, rethrow);
	}

	private writePeerSerialized(
		peer: ActivePeer,
		output: Writable,
		serialized: string,
		rethrow: boolean,
	): void {
		if (peer.closed) return;
		if (output.writableLength > this.maxFrameBytes) {
			output.destroy();
			peer.close();
			return;
		}
		try {
			if (output.destroyed || output.writableEnded) peer.close();
			else output.write(serialized);
		} catch (error) {
			if (rethrow) throw error;
			peer.close();
		}
	}

	private attachStreams(input: Readable, output: Writable, onClosed?: () => void): () => void {
		const decoder = new NdjsonFrameDecoder(this.maxFrameBytes);
		const peer: ActivePeer = {
			ready: false,
			closed: false,
			send: (frame) => this.writePeerFrame(peer, output, frame),
			sendEncoded: (encoded) => this.writePeerSerialized(peer, output, encoded, false),
			close: () => {
				if (peer.closed) return;
				peer.closed = true;
				clearTimeout(helloTimer);
				this.peers.delete(peer);
				if (!this.closed) this.coalescer.flush();
				input.off("data", onData);
				input.off("end", onStreamEnd);
				input.off("close", onStreamEnd);
				input.pause();
				if (Object.is(output, input)) output.end(() => output.destroy());
				this.rejectOrphanedHostCalls(peer);
				onClosed?.();
			},
		};
		this.peers.add(peer);

		const helloTimer = setTimeout(() => {
			if (!peer.ready && !peer.closed) {
				peer.send({ type: "error", code: "HELLO_TIMEOUT", error: "Handshake timed out" });
				peer.close();
			}
		}, this.helloTimeoutMs);
		helloTimer.unref();

		const onStreamEnd = () => peer.close();
		const onData = (chunk: Buffer | string) => {
			if (peer.closed) return;
			try {
				for (const line of decoder.push(chunk)) {
					if (peer.closed) return;
					this.handleLine(peer, line, helloTimer);
				}
			} catch (error) {
				const code = error instanceof NshHostError ? error.code : "PROTOCOL_ERROR";
				peer.send({ type: "error", code, error: sanitizeErrorMessage(error) });
				peer.close();
			}
		};

		output.once("error", onStreamEnd);
		input.on("data", onData);
		input.once("end", onStreamEnd);
		input.once("close", onStreamEnd);
		input.once("error", onStreamEnd);
		return () => peer.close();
	}

	private handleLine(peer: ActivePeer, line: string, helloTimer: ReturnType<typeof setTimeout>): void {
		let frame: ClientToHostFrame;
		try {
			frame = parseClientFrame(line);
		} catch (error) {
			const code = error instanceof NshHostError ? error.code : "BAD_FRAME";
			peer.send({ type: "error", code, error: sanitizeErrorMessage(error) });
			if (!peer.ready) peer.close();
			return;
		}
		if (!peer.ready) {
			this.handleHandshake(peer, frame, helloTimer);
			return;
		}
		if (frame.type === "invoke") {
			const highPriority = HIGH_PRIORITY_RPC_METHODS.has(frame.method);
			const busy = highPriority
				? this.highPriorityInFlight >= MAX_HIGH_PRIORITY_IN_FLIGHT
				: this.inFlight >= MAX_NORMAL_IN_FLIGHT;
			if (busy) {
				peer.send({
					type: "result",
					id: frame.id,
					ok: false,
					code: "BUSY",
					error: "Too many outstanding requests",
				});
				return;
			}
			if (frame.method === "sessions.abort" && typeof frame.args[0] === "string" && frame.args[0]) {
				this.coalescer.dropSession(frame.args[0]);
				notifySessionAbortStarted(frame.args[0]);
			}
			if (highPriority) this.highPriorityInFlight++;
			else this.inFlight++;
			void this.handleInvoke(peer, frame).finally(() => {
				if (highPriority) this.highPriorityInFlight--;
				else this.inFlight--;
			});
			return;
		}
		if (frame.type === "host_call_result") {
			this.handleHostCallResult(peer, frame);
			return;
		}
		peer.send({ type: "error", code: "BAD_FRAME", error: "Unexpected duplicate hello frame" });
	}

	private handleHandshake(
		peer: ActivePeer,
		frame: ClientToHostFrame,
		helloTimer: ReturnType<typeof setTimeout>,
	): void {
		if (frame.type !== "hello") {
			peer.send({ type: "error", code: "BAD_FRAME", error: "Expected hello first" });
			peer.close();
			return;
		}
		clearTimeout(helloTimer);
		this.coalescer.flush();
		peer.ready = true;
		peer.send({
			type: "welcome",
			protocolVersion: PROTOCOL_VERSION,
			hostPid: process.pid,
			currentSeq: this.eventBuffer.currentSeq(),
		});
		if (frame.lastSeq !== undefined) {
			for (const missed of this.eventBuffer.sinceEncoded(frame.lastSeq)) {
				peer.sendEncoded(missed.encoded);
			}
		}
	}

	private async handleInvoke(peer: ActivePeer, frame: InvokeFrame): Promise<void> {
		try {
			const data = await this.onInvoke(frame.method, frame.args);
			peer.send({ type: "result", id: frame.id, ok: true, data: data ?? null });
		} catch (error) {
			const mapped = error instanceof NshHostError ? error : missingExtensionError(error);
			if (!mapped) logUnhandledRpcError(frame.method, error);
			const code = mapped ? mapped.code : "INTERNAL_ERROR";
			const message = mapped ? sanitizeErrorMessage(mapped) : "Backend operation failed";
			peer.send({ type: "result", id: frame.id, ok: false, error: message, code });
		}
	}

	private handleHostCallResult(peer: ActivePeer, frame: HostCallResultFrame): void {
		const pending = this.pendingHostCalls.get(frame.id);
		if (!pending || pending.peer !== peer) return;
		this.pendingHostCalls.delete(frame.id);
		clearTimeout(pending.timer);
		if (frame.ok) {
			pending.resolve(frame.data);
		} else {
			pending.reject(new NshHostError(frame.code ?? "HOST_CALL_FAILED", frame.error));
		}
	}

	private rejectOrphanedHostCalls(peer: ActivePeer): void {
		for (const [id, pending] of this.pendingHostCalls) {
			if (pending.peer !== peer) continue;
			clearTimeout(pending.timer);
			pending.reject(new NshHostError("HOST_UNAVAILABLE", "Host peer disconnected"));
			this.pendingHostCalls.delete(id);
		}
	}
}
