import { randomUUID } from "node:crypto";
import { chmod } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import type { Readable, Writable } from "node:stream";
import { assertTokenFormat, sanitizeErrorMessage, verifyPipeToken } from "./hardening";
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
import { type DroneEvent, NshHostError } from "./types";

export interface NshPipeServerOptions {
	readonly token: string;
	readonly onInvoke: (method: string, args: unknown[]) => Promise<unknown>;
	readonly helloTimeoutMs?: number;
	readonly maxFrameBytes?: number;
	readonly eventBufferCapacity?: number;
}

interface PendingHostCall {
	readonly peer: ActivePeer;
	readonly resolve: (value: unknown) => void;
	readonly reject: (reason: Error) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

interface ActivePeer {
	authenticated: boolean;
	closed: boolean;
	send(frame: HostToClientFrame): void;
	close(): void;
}

export class NshPipeServer {
	private readonly token: string;
	private readonly onInvoke: (method: string, args: unknown[]) => Promise<unknown>;
	private readonly helloTimeoutMs: number;
	private readonly maxFrameBytes: number;
	private readonly eventBuffer: EventRingBuffer;
	private inFlight = 0;
	private readonly peers = new Set<ActivePeer>();
	private readonly pendingHostCalls = new Map<string, PendingHostCall>();
	private unixServer: Server | null = null;

	private closed = false;

	constructor(options: NshPipeServerOptions) {
		assertTokenFormat(options.token);
		this.token = options.token;
		this.onInvoke = options.onInvoke;
		this.helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
		this.maxFrameBytes = Math.min(MAX_FRAME_BYTES, options.maxFrameBytes ?? MAX_FRAME_BYTES);
		this.eventBuffer = new EventRingBuffer(options.eventBufferCapacity ?? EVENT_BUFFER_CAPACITY);
	}

	/** Mode A: attaches the NDJSON pipe protocol directly to a stdio stream pair. */
	attachStdio(input: Readable, output: Writable, onDisconnect?: () => void): () => void {
		const detach = this.attachStreams(input, output, () => {
			onDisconnect?.();
		});
		return detach;
	}

	/** Mode B: opens a strict `0600` Unix Domain Socket (never binds any TCP port). */
	async listenUnixSocket(socketPath: string): Promise<void> {
		if (this.closed || this.unixServer) {
			throw new NshHostError("ALREADY_LISTENING", "Unix socket server is already listening");
		}
		if (!socketPath.startsWith("/") || Buffer.byteLength(socketPath) > 103)
			throw new NshHostError("INVALID_PATH", "Expected absolute Unix socket path up to 103 bytes");
		const server = createServer((socket: Socket) => {
			this.attachStreams(socket, socket);
		});
		await new Promise<void>((resolveListen, rejectListen) => {
			const onError = (error: Error) => {
				server.off("listening", onListening);
				rejectListen(error);
			};
			const onListening = () => {
				server.off("error", onError);
				resolveListen();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			const mask = process.umask(0o177);
			try {
				server.listen({ path: socketPath });
			} finally {
				process.umask(mask);
			}
		});
		try {
			await chmod(socketPath, 0o600);
		} catch (error) {
			server.close();
			throw error;
		}
		this.unixServer = server;
	}

	/** Pushes an event into the 512-item ring buffer and broadcasts to all authenticated peers. */
	emitEvent(event: DroneEvent): void {
		if (event.type === "stream_delta" && Buffer.byteLength(event.delta) > this.maxFrameBytes)
			throw new NshHostError("FRAME_TOO_LARGE", "Event exceeds frame limit");
		const frame = this.eventBuffer.push(event);
		for (const peer of this.peers) {
			if (peer.authenticated && !peer.closed) peer.send(frame);
		}
	}

	currentSeq(): number {
		return this.eventBuffer.currentSeq();
	}

	/**
	 * Reverse OS capability hook (`host_call`) for Rust `nshm` shell (e.g. `os.renderPdfPages`,
	 * `os.resolveProxy`). Fails closed when no authenticated shell peer is connected.
	 */
	callHost(method: string, args: unknown[] = [], timeoutMs = 15_000): Promise<unknown> {
		const peer = this.findAuthenticatedPeer();
		if (!peer) {
			return Promise.reject(
				new NshHostError("HOST_UNAVAILABLE", `No authenticated host shell available for ${method}`),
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

	/** Idempotently closes all peers, rejects pending host calls, and unlinks the Unix socket. */
	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		for (const [id, pending] of this.pendingHostCalls) {
			clearTimeout(pending.timer);
			pending.reject(new NshHostError("HOST_CLOSED", "NSH host shut down"));
			this.pendingHostCalls.delete(id);
		}
		for (const peer of [...this.peers]) {
			peer.close();
		}
		this.peers.clear();
		const server = this.unixServer;

		this.unixServer = null;

		if (server) {
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		}
	}

	private findAuthenticatedPeer(): ActivePeer | undefined {
		for (const peer of this.peers) {
			if (peer.authenticated && !peer.closed) return peer;
		}
		return undefined;
	}

	private attachStreams(input: Readable, output: Writable, onClosed?: () => void): () => void {
		const decoder = new NdjsonFrameDecoder(this.maxFrameBytes);
		const peer: ActivePeer = {
			authenticated: false,
			closed: false,
			send: (frame) => {
				if (peer.closed) return;
				if (output.writableLength > MAX_FRAME_BYTES) {
					output.destroy();
					peer.close();
					return;
				}
				try {
					if (output.destroyed || output.writableEnded) peer.close();
					else output.write(encodeFrame(frame, this.maxFrameBytes));
				} catch (error) {
					if (frame.type === "result" && frame.ok) throw error;
					peer.close();
				}
			},
			close: () => {
				if (peer.closed) return;
				peer.closed = true;
				clearTimeout(helloTimer);
				this.peers.delete(peer);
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
			if (!peer.authenticated && !peer.closed) {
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
				peer.send({ type: "error", code, error: sanitizeErrorMessage(error, [this.token]) });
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
			peer.send({ type: "error", code, error: sanitizeErrorMessage(error, [this.token]) });
			if (!peer.authenticated) peer.close();
			return;
		}
		if (!peer.authenticated) {
			this.handleHandshake(peer, frame, helloTimer);
			return;
		}
		if (frame.type === "invoke") {
			if (this.inFlight >= 64) {
				peer.send({
					type: "result",
					id: frame.id,
					ok: false,
					code: "BUSY",
					error: "Too many outstanding requests",
				});
				return;
			}
			this.inFlight++;
			void this.handleInvoke(peer, frame).finally(() => {
				this.inFlight--;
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
		if (frame.type !== "hello" || !verifyPipeToken(this.token, frame.token)) {
			peer.send({ type: "error", code: "UNAUTHORIZED", error: "Invalid pipe token" });
			peer.close();
			return;
		}
		clearTimeout(helloTimer);
		peer.authenticated = true;
		peer.send({
			type: "welcome",
			protocolVersion: PROTOCOL_VERSION,
			hostPid: process.pid,
			currentSeq: this.eventBuffer.currentSeq(),
		});
		if (frame.lastSeq !== undefined) {
			for (const missed of this.eventBuffer.since(frame.lastSeq)) {
				peer.send(missed);
			}
		}
	}

	private async handleInvoke(peer: ActivePeer, frame: InvokeFrame): Promise<void> {
		try {
			const data = await this.onInvoke(frame.method, frame.args);
			peer.send({ type: "result", id: frame.id, ok: true, data: data ?? null });
		} catch (error) {
			const code = error instanceof NshHostError ? error.code : "INTERNAL_ERROR";
			const message =
				error instanceof NshHostError
					? sanitizeErrorMessage(error, [this.token])
					: "Backend operation failed";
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
