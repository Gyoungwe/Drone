import { statSync } from "node:fs";
import type { SessionMeta, SessionPackageVersion } from "@drone/shared";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { EventBus } from "../session-engine/sdk";
import type { AskGate } from "./ask-gate";

export interface RegisteredSession {
	readonly questionGate?: AskGate;
	readonly packageVersions?: readonly SessionPackageVersion[];
	readonly eventBus?: EventBus;
	session: AgentSession;
	unsubscribe: () => void;
	cwd: string;
	/** 只读会话（subagent 产物检视）：prompt/fork/recall/setModel 等写操作全部拒绝 */
	readOnly?: boolean;
	/** Set when the session has consumed untrusted content; blocks silent calendar mutations. */
	tainted?: boolean;
	taintSources?: readonly string[];
	sessionKind?: "main" | "subagent";
	parentSessionId?: string;
	botName?: string;
	runId?: string;
	/** Set after an explicit abort so a child completion cannot revive this session. */
	wakeupSuppressed?: boolean;
}

/** 维护 sessionId → AgentSession 实例 */
export class SessionRegistry {
	private readonly sessions = new Map<string, RegisteredSession>();
	private readonly lifetimes = new WeakMap<RegisteredSession, AbortController>();

	add(entry: RegisteredSession): void {
		const previous = this.sessions.get(entry.session.sessionId);
		if (previous && previous !== entry) this.revoke(entry.session.sessionId);
		if (!this.lifetimes.has(entry)) this.lifetimes.set(entry, new AbortController());
		this.sessions.set(entry.session.sessionId, entry);
	}

	addLiveSubagent(entry: RegisteredSession): void {
		if (entry.sessionKind !== "subagent" || !entry.parentSessionId || !entry.runId)
			throw new Error("Live child sessions require subagent, parent, and run metadata");
		const previous = this.sessions.get(entry.session.sessionId);
		if (previous) {
			if (
				previous.session !== entry.session ||
				previous.sessionKind !== "subagent" ||
				previous.parentSessionId !== entry.parentSessionId ||
				previous.runId !== entry.runId
			)
				throw new Error(`A different live session already owns child id ${entry.session.sessionId}`);
			return;
		}
		this.add(entry);
	}

	get(sessionId: string): RegisteredSession | undefined {
		return this.sessions.get(sessionId);
	}

	has(sessionId: string): boolean {
		return this.sessions.has(sessionId);
	}

	/** Revoke capabilities before asynchronous SDK shutdown or replacement starts. */
	revoke(sessionId: string): void {
		const entry = this.sessions.get(sessionId);
		if (entry) this.lifetime(entry).abort(new Error("Session caller revoked"));
	}

	private lifetime(entry: RegisteredSession): AbortController {
		const lifetime = this.lifetimes.get(entry);
		if (!lifetime) throw new Error("Session identity is not registered");
		return lifetime;
	}

	signalFor(entry: RegisteredSession): AbortSignal {
		return this.lifetime(entry).signal;
	}

	delete(sessionId: string): void {
		const entry = this.sessions.get(sessionId);
		if (!entry) return;
		this.revoke(sessionId);
		entry.unsubscribe();
		this.sessions.delete(sessionId);
	}

	list(): RegisteredSession[] {
		return [...this.sessions.values()];
	}

	listSubagents(parentSessionId?: string): RegisteredSession[] {
		return this.list().filter(
			(entry) =>
				entry.sessionKind === "subagent" &&
				(parentSessionId === undefined || entry.parentSessionId === parentSessionId),
		);
	}

	toMeta(entry: RegisteredSession): SessionMeta {
		const { session, cwd } = entry;
		// createdAt 用会话文件创建时刻（fork = fork 时刻，语义真实）；SDK 无活跃会话 created 访问器
		let createdAt = Date.now();
		if (session.sessionFile) {
			try {
				createdAt = statSync(session.sessionFile).birthtimeMs;
			} catch {
				// 文件不存在/异常回退当前时刻
			}
		}
		let botId: string | undefined;
		try {
			const branch = session.sessionManager.getBranch();
			for (const item of branch) {
				if (item.type === "custom" && item.customType === "pi-bots:identity") {
					const data = item.data as { v?: unknown; botId?: unknown } | undefined;
					if (data?.v === 1 && typeof data.botId === "string" && data.botId) botId = data.botId;
				}
			}
		} catch {
			/* ignore */
		}
		return {
			sessionId: session.sessionId,
			sessionKind: entry.sessionKind ?? "main",
			...(entry.parentSessionId ? { parentSessionId: entry.parentSessionId } : {}),
			...(entry.botName ? { botName: entry.botName } : {}),
			...(entry.runId ? { runId: entry.runId } : {}),
			sessionFile: session.sessionFile,
			cwd,
			name: session.sessionName,
			modelLabel: session.model?.name,
			model: session.model ? { provider: session.model.provider, modelId: session.model.id } : null,
			thinkingLevel: session.thinkingLevel,
			active: true,
			messageCount: session.messages.length,
			createdAt,
			readOnly: entry.readOnly || undefined,
			...(botId ? { botId } : {}),
		};
	}

	async disposeAll(dispose: (session: AgentSession) => Promise<void>): Promise<void> {
		const results = await Promise.allSettled(
			[...this.sessions].map(async ([sessionId, entry]) => {
				this.revoke(sessionId);
				await dispose(entry.session);
				this.delete(sessionId);
			}),
		);
		const failures = results.filter((result) => result.status === "rejected");
		if (failures.length)
			throw new AggregateError(
				failures.map((result) => result.reason),
				"Session shutdown failed",
			);
	}
}

export type EventForwarder = (sessionId: string, event: AgentSessionEvent) => void;
