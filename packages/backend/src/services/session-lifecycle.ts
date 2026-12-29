import { unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { SessionMeta } from "@drone/shared";
import { disposeSharedLayaPool } from "../extensions/laya-worker-pool";
import { createLogger } from "../log";
import { disposeAllSessionLsCompatShims, disposeSessionLsCompatShim } from "../plugins/session-skill-env";
import { canonicalAsync } from "../project/project-roster";
import { forgetInbox } from "../session/durable-inbox";
import { sessionSidecarDir } from "../session/intent-journal";
import type { RegisteredSession, SessionRegistry } from "../session/registry";
import { TraceRecorder } from "../session/trace";
import { getAgentDir, type SessionEngine } from "../session-engine/engine";
import { hostMcpTransportPool } from "../session-engine/mcp-transport-pool";
import { isSubagentSessionPath } from "../tools/subagent/runner";
import type { SessionHost } from "./session-host";
import { type CachedSessionEntry, SessionListCache } from "./session-list-cache";
import { assertDeletableSessionFile } from "./session-move";

const log = createLogger("backend");

export interface SessionLifecycleCloseHooks {
	/** Cleanup owned by the host before disposing the SDK session. */
	beforeDispose?: (sessionId: string, entry: RegisteredSession) => void | Promise<void>;
	/** Cleanup that historically ran after SDK dispose but before registry removal. */
	afterEngineDispose?: (sessionId: string) => void | Promise<void>;
	/** Cleanup that must happen after the registry entry has been removed. */
	afterDispose?: (sessionId: string) => void | Promise<void>;
}

export interface SessionLifecycleServicePort {
	list(cwd?: string): Promise<SessionMeta[]>;
	listAll(): Promise<SessionMeta[]>;
	findSessionMeta?(sessionId: string): Promise<SessionMeta | undefined>;
	invalidateListCache?(): void;
	close(sessionId: string, hooks?: SessionLifecycleCloseHooks): Promise<boolean>;
}

/**
 * Host-owned coordination for session discovery and disposal.
 *
 * Session creation/opening still needs SessionService's project resource and
 * extension setup. This boundary therefore starts with the low-risk list and
 * close operations, while keeping their registry/SDK ordering in one place.
 */
export class SessionLifecycleService implements SessionLifecycleServicePort {
	private readonly listCache = new SessionListCache();

	constructor(
		private readonly registry: SessionRegistry,
		private readonly engine: SessionEngine,
		private readonly defaultCwd?: string,
		private readonly isArchived?: (sessionId: string) => boolean,
	) {}

	invalidateListCache(): void {
		this.listCache.invalidate();
	}

	private async scanDiskSessions(): Promise<CachedSessionEntry[]> {
		const infos = await this.engine.listAll();
		const valid = infos.filter((info) => info.cwd);
		return Promise.all(
			valid.map(async (info) => ({
				sessionId: info.id,
				sessionFile: info.path,
				cwd: await canonicalAsync(info.cwd || ""),
				name: info.name,
				isSubagent: isSubagentSessionPath(info.path),
				messageCount: info.messageCount,
				createdAt: info.created.getTime(),
				modifiedAt: info.modified.getTime(),
			})),
		);
	}

	private hydrateEntry(entry: CachedSessionEntry, activeIds?: ReadonlySet<string>): SessionMeta {
		const live = this.registry.get(entry.sessionId);
		const active = activeIds ? activeIds.has(entry.sessionId) : Boolean(live);
		return {
			sessionId: entry.sessionId,
			sessionFile: entry.sessionFile,
			cwd: entry.cwd,
			name: entry.name,
			active,
			readOnly: live?.readOnly || entry.isSubagent || undefined,
			sessionKind: entry.isSubagent ? "subagent" : "main",
			messageCount: entry.messageCount,
			createdAt: entry.createdAt,
			modifiedAt: entry.modifiedAt,
			...(this.isArchived?.(entry.sessionId) ? { archived: true } : {}),
		};
	}

	async list(cwd?: string): Promise<SessionMeta[]> {
		const target = cwd || this.defaultCwd || process.cwd();
		const infos = await this.engine.list(target);
		const activeIds = new Set(this.registry.list().map((entry) => entry.session.sessionId));
		const filtered = infos
			.filter((info) => !activeIds.has(info.id))
			.filter((info) => !isSubagentSessionPath(info.path));
		return Promise.all(
			filtered.map(async (info) => ({
				sessionId: info.id,
				sessionFile: info.path,
				cwd: await canonicalAsync(info.cwd || target),
				name: info.name,
				active: false,
				messageCount: info.messageCount,
				createdAt: info.created.getTime(),
				modifiedAt: info.modified.getTime(),
				...(this.isArchived?.(info.id) ? { archived: true } : {}),
			})),
		);
	}

	async listAll(): Promise<SessionMeta[]> {
		const entries = await this.listCache.getAll(getAgentDir(), () => this.scanDiskSessions());
		const activeIds = new Set(this.registry.list().map((entry) => entry.session.sessionId));
		return entries.map((entry) => this.hydrateEntry(entry, activeIds));
	}

	async findSessionMeta(sessionId: string): Promise<SessionMeta | undefined> {
		if (!sessionId) return undefined;
		const entry = await this.listCache.find(getAgentDir(), sessionId, () => this.scanDiskSessions());
		return entry ? this.hydrateEntry(entry) : undefined;
	}

	async close(sessionId: string, hooks: SessionLifecycleCloseHooks = {}): Promise<boolean> {
		const entry = this.registry.get(sessionId);
		if (!entry) return false;
		await hooks.beforeDispose?.(sessionId, entry);
		await this.engine.dispose(entry.session);
		await hooks.afterEngineDispose?.(sessionId);
		this.registry.delete(sessionId);
		this.invalidateListCache();
		await hooks.afterDispose?.(sessionId);
		return true;
	}
}

export async function closeSessionOnHost(host: SessionHost, sessionId: string): Promise<void> {
	const entry = host.registry.get(sessionId);
	if (entry?.sessionKind === "subagent" && !entry.readOnly)
		throw new Error("Use stopSubagentSession to stop a live subagent session");
	const sessionFile = entry?.session.sessionFile;
	const eventBus = entry?.eventBus;
	host.registry.revoke(sessionId);
	host.modelWait.cleanup(sessionId);
	await host.lifecycle.close(sessionId, {
		afterEngineDispose: (id: string) => {
			if (sessionFile) forgetInbox(sessionFile);
			host.recovery.forget(id);
			host.approvals.remove(id);
			for (const askGate of host.askGates.get(id) ?? []) askGate.dispose();
			host.askGates.delete(id);
			host.sessionPermissions.remove(id);
			host.sessionTools.delete(id);
			if (eventBus) host.activeEventBuses.delete(eventBus);
			host.streamGuard.cleanup(id);
			host.eventRates.delete(id);
			host.pendingQueue?.forget(id);
			host.control.forgetSession(id);
			host.resources?.forgetSession(id);
		},
		afterDispose: async (id: string) => {
			await disposeSessionLsCompatShim(getAgentDir(), id);
			await host.traces.stop(id);
			log.info("session closed", id);
		},
	});
}

export async function deleteSessionOnHost(
	host: SessionHost,
	sessionId: string,
	sessionFile?: string,
): Promise<void> {
	const entry = host.registry.get(sessionId);
	const sessionDir = entry?.session.sessionManager.getSessionDir();
	const file = sessionFile ?? entry?.session.sessionManager.getSessionFile();
	if (!file) throw new Error(`Session file not found: ${sessionId}`);
	const agentDir = getAgentDir();
	await assertDeletableSessionFile(file, [join(agentDir, "sessions"), join(agentDir, "sessions-subagents")]);
	if (entry) await host.closeSession(sessionId);
	await unlink(file);
	forgetInbox(file);
	host.archive?.forgetSession(sessionId);
	const dir = sessionDir ?? dirname(file);
	await TraceRecorder.removeAll(dir, sessionId);
	const sidecar = sessionSidecarDir(dir);
	const base = basename(file);
	await Promise.all([
		unlink(join(sidecar, `${base}.inbox.json`)).catch(() => undefined),
		unlink(join(sidecar, `${base}.intents.jsonl`)).catch(() => undefined),
	]);
	host.lifecycle.invalidateListCache();
	log.info("session deleted", sessionId);
}

export async function disposeSessionHost(host: SessionHost): Promise<void> {
	host.modelWait.dispose();
	for (const entry of host.registry.list()) {
		if (entry.session.sessionFile) forgetInbox(entry.session.sessionFile);
	}
	let disposeError: unknown;
	try {
		await host.registry.disposeAll((session) => host.sessionEngine.dispose(session));
	} catch (error) {
		disposeError = error;
	}
	try {
		await host.sessionEngine.disposeModelRuntime?.();
	} catch (error) {
		log.warn("disposeModelRuntime failed during host shutdown", error);
	}
	await disposeAllSessionLsCompatShims(getAgentDir());
	await hostMcpTransportPool.disposeAll();
	await disposeSharedLayaPool(host.fastbrain);
	await host.harness.knowledge.dispose();
	host.getEventService().clear();
	host.approvals.dispose();
	for (const gates of host.askGates.values()) {
		for (const gate of gates) gate.dispose();
	}
	host.askGates.clear();
	host.sessionPermissions.dispose();
	host.askHandlers.clear();
	host.trustHandlers.clear();
	host.askResolvedHandlers.clear();
	host.loginHandlers.clear();
	host.activeEventBuses.clear();
	host.projectTrust.dispose();
	host.traces.disposeAll();
	await host.runtime.dispose();
	log.info("backend disposed");
	if (disposeError !== undefined) throw disposeError;
}
