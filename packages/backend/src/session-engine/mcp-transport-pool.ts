import { createRequire } from "node:module";
import type { McpTransport, McpTransportSendOptions } from "@earendil-works/pi-mcp";
import type { McpServerEntry, McpTransportFactory } from "./sdk";

export const DEFAULT_MCP_IDLE_TTL_MS = 5 * 60 * 1000;

const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const piMcpRuntime: { createDefaultTransport: McpTransportFactory } = requirePi(
	"./extensions/mcp/runtime.js",
);

export interface HostMcpTransportPoolOptions {
	/** Underlying transport factory; defaults to Pi's built-in stdio/HTTP transport factory. */
	readonly baseFactory?: McpTransportFactory;
	/** Idle timeout in ms before an active MCP transport is gracefully closed (default 5 min; <=0 disables). */
	readonly idleTtlMs?: number;
}

interface TrackedTransport {
	readonly scopeId: string;
	readonly serverName: string;
	readonly transport: McpTransport;
	idleTimer: ReturnType<typeof setTimeout> | null;
	closed: boolean;
}

/**
 * Host-level MCP transport lifecycle manager.
 * - Tracks every spawned MCP transport by session/scope id and server name.
 * - Automatically closes idle transports after `idleTtlMs` (Pi's McpServerConnection reconnects on next call).
 * - Guarantees 100% deterministic cleanup on session dispose/archive and host shutdown.
 */
export class HostMcpTransportPool {
	private readonly baseFactory: McpTransportFactory;
	private readonly idleTtlMs: number;
	private readonly active = new Set<TrackedTransport>();
	private totalSpawned = 0;

	constructor(options: HostMcpTransportPoolOptions = {}) {
		this.baseFactory = options.baseFactory ?? piMcpRuntime.createDefaultTransport;
		this.idleTtlMs = options.idleTtlMs ?? DEFAULT_MCP_IDLE_TTL_MS;
	}

	/** Number of currently open MCP transports across all scopes. */
	activeCount(scopeId?: string): number {
		if (!scopeId) return this.active.size;
		let count = 0;
		for (const item of this.active) {
			if (item.scopeId === scopeId) count += 1;
		}
		return count;
	}

	/** Total number of transports created by this pool (monotonic diagnostic counter). */
	spawnCount(): number {
		return this.totalSpawned;
	}

	/** Build a Pi-compatible `McpTransportFactory` scoped to a single session. */
	factoryForScope(scopeId: string): McpTransportFactory {
		return (entry: McpServerEntry, cwd: string, authProvider) => {
			const raw = this.baseFactory(entry, cwd, authProvider);
			this.totalSpawned += 1;
			return this.wrapTransport(scopeId, entry.name, raw);
		};
	}

	private wrapTransport(scopeId: string, serverName: string, raw: McpTransport): McpTransport {
		const record: TrackedTransport = {
			scopeId,
			serverName,
			transport: raw,
			idleTimer: null,
			closed: false,
		};
		this.active.add(record);

		const clearIdle = () => {
			if (record.idleTimer) {
				clearTimeout(record.idleTimer);
				record.idleTimer = null;
			}
		};

		const markClosed = () => {
			if (record.closed) return;
			record.closed = true;
			clearIdle();
			this.active.delete(record);
		};

		const touch = () => {
			if (record.closed || this.idleTtlMs <= 0) return;
			clearIdle();
			record.idleTimer = setTimeout(() => {
				record.idleTimer = null;
				if (record.closed) return;
				markClosed();
				void raw.close().catch(() => undefined);
			}, this.idleTtlMs);
			record.idleTimer.unref?.();
		};

		raw.onClose(() => markClosed());

		const wrapped: McpTransport = {
			...(raw.sendsHeaders !== undefined ? { sendsHeaders: raw.sendsHeaders } : {}),
			...(raw.setProtocolVersion ? { setProtocolVersion: (v: string) => raw.setProtocolVersion?.(v) } : {}),
			async start() {
				await raw.start();
				touch();
			},
			async send(message, options?: McpTransportSendOptions) {
				touch();
				try {
					await raw.send(message, options);
				} finally {
					touch();
				}
			},
			async close() {
				markClosed();
				await raw.close();
			},
			onMessage(listener) {
				return raw.onMessage((message) => {
					touch();
					listener(message);
				});
			},
			onError(listener) {
				return raw.onError(listener);
			},
			onClose(listener) {
				return raw.onClose(() => {
					markClosed();
					listener();
				});
			},
		};
		return wrapped;
	}

	/** Close every active MCP transport belonging to `scopeId` (e.g. on session dispose or archive). */
	async disposeScope(scopeId: string): Promise<void> {
		const targets = [...this.active].filter((item) => item.scopeId === scopeId);
		await this.closeRecords(targets);
	}

	/** Close every active MCP transport across the entire host (e.g. on host shutdown). */
	async disposeAll(): Promise<void> {
		const targets = [...this.active];
		await this.closeRecords(targets);
	}

	private async closeRecords(targets: readonly TrackedTransport[]): Promise<void> {
		await Promise.allSettled(
			targets.map(async (record) => {
				if (record.idleTimer) {
					clearTimeout(record.idleTimer);
					record.idleTimer = null;
				}
				record.closed = true;
				this.active.delete(record);
				await record.transport.close().catch(() => undefined);
			}),
		);
	}
}

/** Shared host-wide MCP transport pool used by `builtinMcp`. */
export const hostMcpTransportPool = new HostMcpTransportPool();
