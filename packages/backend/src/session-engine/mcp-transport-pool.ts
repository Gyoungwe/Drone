import { createRequire } from "node:module";
import type { McpTransport, McpTransportSendOptions } from "@earendil-works/pi-mcp";
import { assertManagedDesktopTransportAllowed } from "./mcp-managed-desktop";
import { getAgentDir, type McpServerEntry, type McpTransportFactory } from "./sdk";

export const DEFAULT_MCP_IDLE_TTL_MS = 5 * 60 * 1000;

const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const piMcpRuntime: { createDefaultTransport: McpTransportFactory } = requirePi(
	"./extensions/mcp/runtime.js",
);

export interface McpTransportAuthDecision {
	readonly allowed: boolean;
	readonly reason?: string;
	readonly entry?: McpServerEntry;
	readonly injectedCount?: number;
}

export type McpTransportAuthHook = (context: {
	readonly scopeId: string;
	readonly serverName: string;
	readonly entry: McpServerEntry;
	readonly cwd: string;
}) => McpTransportAuthDecision;

export interface McpTransportRedactor {
	redactString(text: string): string;
}

export interface HostMcpTransportPoolOptions {
	/** Underlying transport factory; defaults to Pi's built-in stdio/HTTP transport factory. */
	readonly baseFactory?: McpTransportFactory;
	/** Idle timeout in ms before an active MCP transport is gracefully closed (default 5 min; <=0 disables). */
	readonly idleTtlMs?: number;
	/** Optional host ownership & grant guard checked before every transport creation. */
	readonly authorizeTransport?: McpTransportAuthHook;
	/** Optional redactor applied to transport error messages. */
	readonly redactor?: McpTransportRedactor;
	/** Optional agentDir override for live managed Computer Use toggle checks. */
	readonly agentDir?: string;
}

interface TrackedTransport {
	readonly scopeId: string;
	readonly serverName: string;
	readonly source?: string;
	readonly transport: McpTransport;
	idleTimer: ReturnType<typeof setTimeout> | null;
	closed: boolean;
	cleanupListeners?: () => void;
}

const NON_NEGATIVE_INT_RE = /^(?:0|[1-9]\d*)$/u;

function redactDeepValue(
	redactor: McpTransportRedactor,
	value: unknown,
	seen = new WeakMap<object, unknown>(),
): unknown {
	if (typeof value === "string") return redactor.redactString(value);
	if (value === null || typeof value !== "object") return value;
	if (seen.has(value)) return seen.get(value);
	if (value instanceof Error) return redactTransportError(redactor, value, seen);
	if (Array.isArray(value)) {
		const mapped = value.map((item) => redactDeepValue(redactor, item, seen));
		const res = mapped.some((v, i) => v !== value[i]) ? mapped : value;
		seen.set(value, res);
		return res;
	}
	const out: Record<string, unknown> = {};
	let changed = false;
	seen.set(value, out);
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		const next = redactDeepValue(redactor, v, seen);
		if (next !== v) changed = true;
		out[k] = next;
	}
	if (!changed) seen.set(value, value);
	return changed ? out : value;
}

function redactTransportError(
	redactor: McpTransportRedactor,
	err: unknown,
	seen = new WeakMap<object, unknown>(),
): unknown {
	if (!(err instanceof Error)) return redactDeepValue(redactor, err, seen);
	if (seen.has(err)) return seen.get(err);
	const safeMsg = redactor.redactString(err.message);
	const rawCause = (err as { cause?: unknown }).cause;
	const opts = rawCause !== undefined ? { cause: redactTransportError(redactor, rawCause, seen) } : undefined;
	const cloned =
		err instanceof AggregateError
			? new AggregateError(
					err.errors.map((e) => redactTransportError(redactor, e, seen)),
					safeMsg,
					opts,
				)
			: new Error(safeMsg, opts);
	cloned.name = err.name;
	if (err.stack) cloned.stack = redactor.redactString(err.stack);
	seen.set(err, cloned);
	for (const [k, v] of Object.entries(err)) {
		(cloned as unknown as Record<string, unknown>)[k] = redactDeepValue(redactor, v, seen);
	}
	return cloned;
}

function jsonRpcIdKey(id: unknown): string | undefined {
	if (typeof id === "number" && Number.isFinite(id)) return `n:${id}`;
	if (typeof id === "string") {
		if (NON_NEGATIVE_INT_RE.test(id)) {
			const parsed = Number(id);
			if (Number.isSafeInteger(parsed)) return `n:${parsed}`;
		}
		return `s:${id}`;
	}
	return undefined;
}

function asJsonRpcRecords(message: unknown): Record<string, unknown>[] {
	const items = Array.isArray(message) ? message : [message];
	const records: Record<string, unknown>[] = [];
	for (const item of items) {
		if (item && typeof item === "object" && !Array.isArray(item)) {
			records.push(item as Record<string, unknown>);
		}
	}
	return records;
}

function cancelledRequestKey(rec: Record<string, unknown>): string | undefined {
	if (rec.method !== "notifications/cancelled") return undefined;
	const params = rec.params;
	if (!params || typeof params !== "object" || Array.isArray(params)) return undefined;
	return jsonRpcIdKey((params as Record<string, unknown>).requestId);
}

function extractOutgoingKeys(message: unknown): { reqKeys: string[]; cancelKeys: string[] } {
	const reqKeys: string[] = [];
	const cancelKeys: string[] = [];
	for (const rec of asJsonRpcRecords(message)) {
		const cancelKey = cancelledRequestKey(rec);
		if (cancelKey) {
			cancelKeys.push(cancelKey);
			continue;
		}
		if (typeof rec.method === "string") {
			const reqKey = jsonRpcIdKey(rec.id);
			if (reqKey) reqKeys.push(reqKey);
		}
	}
	return { reqKeys, cancelKeys };
}

function extractIncomingSettledKeys(message: unknown): string[] {
	const settled: string[] = [];
	for (const rec of asJsonRpcRecords(message)) {
		const cancelKey = cancelledRequestKey(rec);
		if (cancelKey) {
			settled.push(cancelKey);
			continue;
		}
		if (typeof rec.method !== "string") {
			const respKey = jsonRpcIdKey(rec.id);
			if (respKey) settled.push(respKey);
		}
	}
	return settled;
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
	private readonly agentDir?: string;
	private authorizeTransport?: McpTransportAuthHook;
	private redactor?: McpTransportRedactor;
	private readonly active = new Set<TrackedTransport>();
	private totalSpawned = 0;

	constructor(options: HostMcpTransportPoolOptions = {}) {
		this.baseFactory = options.baseFactory ?? piMcpRuntime.createDefaultTransport;
		this.idleTtlMs = options.idleTtlMs ?? DEFAULT_MCP_IDLE_TTL_MS;
		this.agentDir = options.agentDir;
		this.authorizeTransport = options.authorizeTransport;
		this.redactor = options.redactor;
	}

	/** Install or replace the host-level ownership & grant authorization guard. */
	setAuthorizeTransport(hook: McpTransportAuthHook | undefined): void {
		this.authorizeTransport = hook;
	}

	/** Install or replace the host-level secret redactor for transport diagnostics. */
	setRedactor(redactor: McpTransportRedactor | undefined): void {
		this.redactor = redactor;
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
			let resolvedEntry = entry;
			if (this.authorizeTransport) {
				const decision = this.authorizeTransport({ scopeId, serverName: entry.name, entry, cwd });
				if (!decision.allowed) {
					throw new Error(
						`MCP transport denied for "${entry.name}" in scope "${scopeId}": ${decision.reason ?? "grant_unavailable"}`,
					);
				}
				if (decision.entry) resolvedEntry = decision.entry;
			}
			const poolAgentDir = this.agentDir ?? getAgentDir();
			assertManagedDesktopTransportAllowed(resolvedEntry, poolAgentDir);
			let raw: McpTransport;
			try {
				raw = this.baseFactory(resolvedEntry, cwd, authProvider);
			} catch (err) {
				throw this.redactor ? redactTransportError(this.redactor, err) : err;
			}
			this.totalSpawned += 1;
			return this.wrapTransport(scopeId, resolvedEntry, poolAgentDir, raw);
		};
	}

	private createTransportLifecycle(record: TrackedTransport, raw: McpTransport) {
		const inFlight = new Set<string>();
		let pendingSends = 0;
		const clearIdle = () => {
			if (!record.idleTimer) return;
			clearTimeout(record.idleTimer);
			record.idleTimer = null;
		};
		let offRawClose: (() => void) | undefined;
		let offRawMessage: (() => void) | undefined;
		const cleanupListeners = () => {
			offRawClose?.();
			offRawClose = undefined;
			offRawMessage?.();
			offRawMessage = undefined;
		};
		record.cleanupListeners = cleanupListeners;
		const markClosed = () => {
			if (record.closed) return;
			record.closed = true;
			clearIdle();
			inFlight.clear();
			cleanupListeners();
			this.active.delete(record);
		};
		const touch = () => {
			if (record.closed || this.idleTtlMs <= 0) return;
			clearIdle();
			if (inFlight.size > 0 || pendingSends > 0) return;
			record.idleTimer = setTimeout(() => {
				record.idleTimer = null;
				if (record.closed || inFlight.size > 0 || pendingSends > 0) return;
				markClosed();
				void raw.close().catch(() => undefined);
			}, this.idleTtlMs);
			record.idleTimer.unref?.();
		};
		offRawClose = raw.onClose(() => markClosed());
		offRawMessage = raw.onMessage((message) => {
			for (const settledKey of extractIncomingSettledKeys(message)) inFlight.delete(settledKey);
			touch();
		});
		const send = async (message: Parameters<McpTransport["send"]>[0], options?: McpTransportSendOptions) => {
			pendingSends += 1;
			clearIdle();
			const { reqKeys, cancelKeys } = extractOutgoingKeys(message);
			for (const reqKey of reqKeys) inFlight.add(reqKey);
			for (const cancelKey of cancelKeys) inFlight.delete(cancelKey);
			try {
				await raw.send(message, options);
			} catch (error) {
				for (const reqKey of reqKeys) inFlight.delete(reqKey);
				throw this.redactor ? redactTransportError(this.redactor, error) : error;
			} finally {
				pendingSends = Math.max(0, pendingSends - 1);
				touch();
			}
		};
		return { markClosed, touch, send };
	}

	private wrapTransport(
		scopeId: string,
		entry: McpServerEntry,
		agentDir: string,
		raw: McpTransport,
	): McpTransport {
		const record: TrackedTransport = {
			scopeId,
			serverName: entry.name,
			source: (entry as unknown as { readonly source?: string }).source,
			transport: raw,
			idleTimer: null,
			closed: false,
		};
		this.active.add(record);
		const { markClosed, touch, send: baseSend } = this.createTransportLifecycle(record, raw);
		const send: McpTransport["send"] = async (msg, opts) => {
			assertManagedDesktopTransportAllowed(entry, agentDir);
			return baseSend(msg, opts);
		};
		return {
			...(raw.sendsHeaders !== undefined ? { sendsHeaders: raw.sendsHeaders } : {}),
			...(raw.setProtocolVersion ? { setProtocolVersion: (v: string) => raw.setProtocolVersion?.(v) } : {}),
			start: async () => {
				try {
					await raw.start();
				} catch (error) {
					markClosed();
					throw this.redactor ? redactTransportError(this.redactor, error) : error;
				}
				touch();
			},
			send,
			close: async () => {
				markClosed();
				await raw.close();
			},
			onMessage: (fn) =>
				raw.onMessage((msg) =>
					fn((this.redactor ? redactDeepValue(this.redactor, msg) : msg) as Parameters<typeof fn>[0]),
				),
			onError: (fn) =>
				raw.onError((err) => fn((this.redactor ? redactTransportError(this.redactor, err) : err) as Error)),
			onClose: (fn) =>
				raw.onClose(() => {
					markClosed();
					fn();
				}),
		};
	}

	/** Close active MCP transports belonging to `serverName` (optionally filtered by `scopeId` and `source`). */
	async disposeServer(serverName: string, scopeId?: string, source?: string): Promise<void> {
		const targets = [...this.active].filter(
			(item) =>
				item.serverName === serverName &&
				(scopeId === undefined || item.scopeId === scopeId) &&
				(source === undefined || item.source === source),
		);
		await this.closeRecords(targets);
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
				record.cleanupListeners?.();
				this.active.delete(record);
				await record.transport.close().catch(() => undefined);
			}),
		);
	}
}

/** Shared host-wide MCP transport pool used by `builtinMcp`. */
export const hostMcpTransportPool = new HostMcpTransportPool();
