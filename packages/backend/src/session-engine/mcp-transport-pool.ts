import { createRequire } from "node:module";
import type { McpTransport, McpTransportSendOptions } from "@earendil-works/pi-mcp";
import { assertManagedDesktopTransportAllowed } from "./mcp-managed-desktop";
import { createManagedViewerMcpTransport } from "./mcp-managed-viewers";
import {
	type AbortableTrackedTransport,
	abortTrackedTransports,
	forceCloseTrackedTransport,
} from "./mcp-transport-abort";
import {
	extractIncomingSettledKeys,
	extractOutgoingKeys,
	type McpTransportRedactor,
	redactDeepValue,
	redactTransportError,
} from "./mcp-transport-redact";
import { getAgentDir, type McpServerEntry, type McpTransportFactory } from "./sdk";

export type { McpTransportRedactor } from "./mcp-transport-redact";
export const DEFAULT_MCP_IDLE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_MCP_ABORT_GRACE_MS = 150;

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
export interface HostMcpTransportPoolOptions {
	readonly baseFactory?: McpTransportFactory;
	readonly idleTtlMs?: number;
	readonly authorizeTransport?: McpTransportAuthHook;
	readonly redactor?: McpTransportRedactor;
	readonly agentDir?: string;
}
interface TrackedTransport extends AbortableTrackedTransport {
	readonly scopeId: string;
	readonly serverName: string;
	readonly source?: string;
	readonly closeListeners: Set<() => void>;
	idleTimer: ReturnType<typeof setTimeout> | null;
	cleanupListeners?: () => void;
}

function addSetMap<K, V>(map: Map<K, Set<V>>, key: K, val: V): () => void {
	const set = map.get(key) ?? new Set<V>();
	map.set(key, set);
	set.add(val);
	return () => {
		set.delete(val);
		if (set.size === 0) map.delete(key);
	};
}

/** Host-level MCP transport pool: tracks per-scope transports, reaps idle ones, force-kills on abort. */
export class HostMcpTransportPool {
	private readonly baseFactory: McpTransportFactory;
	private readonly idleTtlMs: number;
	private readonly agentDir?: string;
	private authorizeTransport?: McpTransportAuthHook;
	private redactor?: McpTransportRedactor;
	private readonly active = new Set<TrackedTransport>();
	private readonly sessionScopes = new Map<string, Set<string>>();
	private readonly scopeSessionIds = new Map<string, string>();
	private readonly scopeAbortHooks = new Map<string, Set<() => void>>();
	private totalSpawned = 0;

	constructor(options: HostMcpTransportPoolOptions = {}) {
		this.baseFactory = options.baseFactory ?? piMcpRuntime.createDefaultTransport;
		this.idleTtlMs = options.idleTtlMs ?? DEFAULT_MCP_IDLE_TTL_MS;
		this.agentDir = options.agentDir;
		this.authorizeTransport = options.authorizeTransport;
		this.redactor = options.redactor;
	}

	setAuthorizeTransport(hook: McpTransportAuthHook | undefined): void {
		this.authorizeTransport = hook;
	}
	setRedactor(redactor: McpTransportRedactor | undefined): void {
		this.redactor = redactor;
	}
	bindSessionScope(sessionId: string, scopeId: string): () => void {
		if (!sessionId || !scopeId) return () => undefined;
		this.scopeSessionIds.set(scopeId, sessionId);
		const unbind = addSetMap(this.sessionScopes, sessionId, scopeId);
		return () => {
			if (this.scopeSessionIds.get(scopeId) === sessionId) this.scopeSessionIds.delete(scopeId);
			unbind();
		};
	}
	registerScopeAbortHook(scopeId: string, hook: () => void): () => void {
		return addSetMap(this.scopeAbortHooks, scopeId, hook);
	}
	activeCount(scopeId?: string): number {
		if (!scopeId) return this.active.size;
		const matched = this.resolveScopes(scopeId);
		return [...this.active].filter((i) => matched.has(i.scopeId)).length;
	}
	spawnCount(): number {
		return this.totalSpawned;
	}

	factoryForScope(scopeId: string): McpTransportFactory {
		return (entry: McpServerEntry, cwd: string, authProvider) => {
			let resolved = entry;
			if (this.authorizeTransport) {
				const d = this.authorizeTransport({ scopeId, serverName: entry.name, entry, cwd });
				if (!d.allowed)
					throw new Error(
						`MCP transport denied for "${entry.name}" in scope "${scopeId}": ${d.reason ?? "grant_unavailable"}`,
					);
				if (d.entry) resolved = d.entry;
			}
			const poolDir = this.agentDir ?? getAgentDir();
			assertManagedDesktopTransportAllowed(resolved, poolDir);
			let raw: McpTransport;
			try {
				raw =
					createManagedViewerMcpTransport(resolved, poolDir, cwd, this.scopeSessionIds.get(scopeId)) ??
					this.baseFactory(resolved, cwd, authProvider);
			} catch (err) {
				throw this.redactor ? redactTransportError(this.redactor, err) : err;
			}
			this.totalSpawned += 1;
			return this.wrapTransport(scopeId, resolved, poolDir, raw);
		};
	}

	private resolveScopes(id: string): Set<string> {
		return new Set([id, ...(this.sessionScopes.get(id) ?? [])]);
	}

	private notifyDrained(rec: TrackedTransport): void {
		if (!rec.closed && (rec.inFlight.size > 0 || rec.starting)) return;
		for (const wake of [...rec.drainWaiters]) {
			rec.drainWaiters.delete(wake);
			wake();
		}
	}

	private closeRecordState(rec: TrackedTransport): void {
		if (rec.closed) return;
		rec.closed = true;
		rec.starting = false;
		if (rec.idleTimer) clearTimeout(rec.idleTimer);
		rec.idleTimer = null;
		rec.inFlight.clear();
		rec.cleanupListeners?.();
		this.active.delete(rec);
		this.notifyDrained(rec);
		for (const fn of [...rec.closeListeners]) {
			try {
				fn();
			} catch {
				/* isolate */
			}
		}
		rec.closeListeners.clear();
	}

	private createLifecycle(rec: TrackedTransport, raw: McpTransport) {
		let pendingSends = 0;
		const clearIdle = () => {
			if (rec.idleTimer) clearTimeout(rec.idleTimer);
			rec.idleTimer = null;
		};
		const markClosed = () => this.closeRecordState(rec);
		rec.markClosed = markClosed;
		const offClose = raw.onClose(markClosed);
		const touch = () => {
			if (rec.closed || this.idleTtlMs <= 0 || rec.inFlight.size > 0 || pendingSends > 0) return;
			clearIdle();
			rec.idleTimer = setTimeout(() => {
				rec.idleTimer = null;
				if (!rec.closed && rec.inFlight.size === 0 && pendingSends === 0) {
					markClosed();
					void raw.close().catch(() => undefined);
				}
			}, this.idleTtlMs);
			rec.idleTimer.unref?.();
		};
		const offMsg = raw.onMessage((msg) => {
			for (const key of extractIncomingSettledKeys(msg)) rec.inFlight.delete(key);
			this.notifyDrained(rec);
			touch();
		});
		rec.cleanupListeners = () => {
			offClose();
			offMsg();
		};
		const send = async (msg: Parameters<McpTransport["send"]>[0], opts?: McpTransportSendOptions) => {
			pendingSends += 1;
			clearIdle();
			const { reqEntries, cancelKeys } = extractOutgoingKeys(msg);
			for (const { key, raw: rawId } of reqEntries) rec.inFlight.set(key, rawId);
			for (const ck of cancelKeys) rec.inFlight.delete(ck);
			try {
				await raw.send(msg, opts);
			} catch (err) {
				for (const { key } of reqEntries) rec.inFlight.delete(key);
				this.notifyDrained(rec);
				throw this.redactor ? redactTransportError(this.redactor, err) : err;
			} finally {
				pendingSends = Math.max(0, pendingSends - 1);
				this.notifyDrained(rec);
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
		const rec: TrackedTransport = {
			scopeId,
			serverName: entry.name,
			source: (entry as unknown as { readonly source?: string }).source,
			transport: raw,
			inFlight: new Map(),
			drainWaiters: new Set(),
			closeListeners: new Set(),
			starting: false,
			idleTimer: null,
			closed: false,
			markClosed: () => undefined,
		};
		this.active.add(rec);
		const { markClosed, touch, send: baseSend } = this.createLifecycle(rec, raw);
		return {
			...(raw.sendsHeaders !== undefined ? { sendsHeaders: raw.sendsHeaders } : {}),
			...(raw.setProtocolVersion ? { setProtocolVersion: (v: string) => raw.setProtocolVersion?.(v) } : {}),
			start: async () => {
				if (rec.closed) throw new Error(`MCP transport "${entry.name}" already closed`);
				rec.starting = true;
				try {
					await raw.start();
					rec.starting = false;
				} catch (err) {
					markClosed();
					throw this.redactor ? redactTransportError(this.redactor, err) : err;
				}
				if (rec.closed) throw new Error(`MCP transport "${entry.name}" closed during startup`);
				this.notifyDrained(rec);
				touch();
			},
			send: async (msg, opts) => {
				assertManagedDesktopTransportAllowed(entry, agentDir);
				return baseSend(msg, opts);
			},
			close: async () => {
				markClosed();
				await raw.close();
			},
			onMessage: (fn) =>
				raw.onMessage((m) =>
					fn((this.redactor ? redactDeepValue(this.redactor, m) : m) as Parameters<typeof fn>[0]),
				),
			onError: (fn) =>
				raw.onError((e) => fn((this.redactor ? redactTransportError(this.redactor, e) : e) as Error)),
			onClose: (fn) => {
				if (rec.closed) return () => undefined;
				rec.closeListeners.add(fn);
				return () => rec.closeListeners.delete(fn);
			},
		};
	}

	/** Cancels in-flight MCP calls for a scope/session, force-killing stubborn transports after `graceMs`. */
	async abortScopeInFlight(
		scopeOrSessionId: string,
		graceMs = DEFAULT_MCP_ABORT_GRACE_MS,
	): Promise<{ readonly cancelled: number; readonly killed: number }> {
		const scopes = this.resolveScopes(scopeOrSessionId);
		for (const s of scopes)
			for (const hook of [...(this.scopeAbortHooks.get(s) ?? [])]) {
				try {
					hook();
				} catch {
					/* isolate */
				}
			}
		const targets = [...this.active].filter(
			(i) => scopes.has(i.scopeId) && (i.inFlight.size > 0 || i.starting),
		);
		return abortTrackedTransports(targets, graceMs);
	}

	private closeWhere(pred: (item: TrackedTransport) => boolean): Promise<unknown> {
		return Promise.allSettled([...this.active].filter(pred).map(forceCloseTrackedTransport));
	}
	async disposeServer(serverName: string, scopeId?: string, source?: string): Promise<void> {
		const scopes = scopeId !== undefined ? this.resolveScopes(scopeId) : undefined;
		await this.closeWhere(
			(i) =>
				i.serverName === serverName && (!scopes || scopes.has(i.scopeId)) && (!source || i.source === source),
		);
	}
	async disposeScope(scopeId: string): Promise<void> {
		const scopes = this.resolveScopes(scopeId);
		await this.closeWhere((i) => scopes.has(i.scopeId));
	}
	async disposeAll(): Promise<void> {
		await this.closeWhere(() => true);
	}
}

export const hostMcpTransportPool = new HostMcpTransportPool();
