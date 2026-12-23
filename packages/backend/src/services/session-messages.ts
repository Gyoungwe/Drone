import { existsSync } from "node:fs";
import type { DroneRuntime, ImageInput, SessionMessage, SessionMeta, TodoItem } from "@drone/shared";
import {
	extractTodos,
	formatSkillCommand,
	parseExpandedSkillInvocation,
	TODO_REMINDER_CUSTOM_TYPE,
	TODO_TOOL_NAME,
} from "@drone/shared";
import type { AgentSession, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	assignEntryIds,
	assignToolStartTimes,
	blockImages,
	blockText,
	type RawMessage,
	resolveForkEntryId,
	resolveRecallEntryId,
	subagentPanelRawMessages,
	toSessionMessages,
} from "../session/messages";
import { getAgentDir } from "../session-engine/engine";
import { isSubagentSessionPath } from "../tools/subagent/runner";
import {
	type PersistedMessagesPage,
	PersistedSessionMessagesCache,
	type ReadPersistedMessagesOptions,
	type SessionMessagesCacheOptions,
	sliceMessagesPage,
} from "./session-messages-cache";

export interface SessionMessageHost {
	runtime: DroneRuntime;
	registry: {
		get(id: string): { session: AgentSession; readOnly?: boolean } | undefined;
	};
	sessionEngine: {
		openManager(
			filePath: string,
			sessionDir?: string,
		): { createBranchedSession(entryId: string): string | undefined };
		exportHtml(session: AgentSession): Promise<string>;
		exportJsonl(session: AgentSession): Promise<string>;
	};
	listAllSessions: () => Promise<SessionMeta[]>;
	findSessionMeta?: (sessionId: string) => Promise<SessionMeta | undefined>;
	openSession: (path: string) => Promise<SessionMeta>;
	requireSession: (id: string) => {
		session: AgentSession;
		readOnly?: boolean;
	};
	log: { info: (message: string, ...args: unknown[]) => void };
}

/** History projection, todo lookup, fork and recall semantics for a session. */
export class SessionMessageService {
	static readonly RECALLED_MARKER_TYPE = "message-recalled";

	private readonly persistedCache: PersistedSessionMessagesCache;

	constructor(
		private readonly host: SessionMessageHost,
		cacheOptions?: SessionMessagesCacheOptions,
	) {
		this.persistedCache = new PersistedSessionMessagesCache(cacheOptions);
	}

	async exportSession(sessionId: string, format: "html" | "jsonl"): Promise<string> {
		const entry = this.host.requireSession(sessionId);
		return format === "html"
			? await this.host.sessionEngine.exportHtml(entry.session)
			: await this.host.sessionEngine.exportJsonl(entry.session);
	}

	async getSessionMessages(sessionId: string): Promise<SessionMessage[]> {
		const entry = this.host.requireSession(sessionId);
		const branch = entry.session.sessionManager.getBranch();
		const panelRecords = subagentPanelRawMessages(branch);
		const live = entry.session.messages as RawMessage[];
		const merged = panelRecords.length > 0 ? mergeRawByTimestamp(live, panelRecords) : live;
		const messages = toSessionMessages(merged, { mediaAgentDir: getAgentDir() });
		assignEntryIds(messages, branch);
		assignToolStartTimes(messages, branch);
		return messages;
	}

	async peekSubagentMessages(filePath: string): Promise<SessionMessage[]> {
		if (!isSubagentSessionPath(filePath)) throw new Error("Not a subagent session file");
		return this.persistedCache.readAll(filePath, getAgentDir());
	}

	async peekSessionMessages(sessionId: string, knownMeta?: SessionMeta): Promise<SessionMessage[] | null> {
		if (this.host.registry.get(sessionId)) return this.getSessionMessages(sessionId);
		const sessionFile = await this.resolvePersistedSessionFile(sessionId, knownMeta);
		if (!sessionFile) return null;
		try {
			return await this.persistedCache.readAll(sessionFile, getAgentDir());
		} catch {
			return null;
		}
	}

	/** Reads a tail page of a session's messages using the mtime+size LRU cache or fast tail-window parser. */
	async peekSessionMessagesTail(
		sessionId: string,
		options: ReadPersistedMessagesOptions = {},
		knownMeta?: SessionMeta,
	): Promise<PersistedMessagesPage | null> {
		if (this.host.registry.get(sessionId)) {
			return sliceMessagesPage(await this.getSessionMessages(sessionId), options);
		}
		const sessionFile = await this.resolvePersistedSessionFile(sessionId, knownMeta);
		if (!sessionFile) return null;
		try {
			return await this.persistedCache.readTail(sessionFile, {
				...options,
				mediaAgentDir: options.mediaAgentDir ?? getAgentDir(),
			});
		} catch {
			return null;
		}
	}

	invalidatePersistedCache(filePath?: string): void {
		this.persistedCache.invalidate(filePath);
	}

	private async resolvePersistedSessionFile(
		sessionId: string,
		knownMeta?: SessionMeta,
	): Promise<string | undefined> {
		const meta =
			knownMeta ??
			(this.host.findSessionMeta
				? await this.host.findSessionMeta(sessionId)
				: (await this.host.listAllSessions()).find((item) => item.sessionId === sessionId));
		return meta?.sessionFile;
	}

	async getTodos(sessionId: string): Promise<TodoItem[]> {
		const entry = this.host.requireSession(sessionId);
		for (const raw of [...entry.session.messages].reverse()) {
			const message = raw as RawMessage;
			if (message.role === "toolResult" && message.toolName === TODO_TOOL_NAME && !message.isError) {
				const todos = extractTodos(message.details);
				if (todos) return todos;
			}
			if (message.role === "custom" && message.customType === TODO_REMINDER_CUSTOM_TYPE) {
				const todos = extractTodos(message.details);
				if (todos) return todos;
			}
		}
		return [];
	}

	async forkSession(sessionId: string, ref: { entryId?: string; text?: string }): Promise<SessionMeta> {
		const entry = this.host.requireSession(sessionId);
		if (entry.readOnly) throw new Error("Cannot fork a read-only subagent transcript");
		if (entry.session.isStreaming || entry.session.isCompacting)
			throw new Error("Cannot fork while the agent is running or context is compacting");
		const sourceManager = entry.session.sessionManager;
		const targetId = resolveForkEntryId(sourceManager, ref);
		const file = sourceManager.getSessionFile();
		if (!file || !existsSync(file))
			throw new Error("This session has not been saved yet. Send a message first.");
		const forkedManager = this.host.sessionEngine.openManager(file, sourceManager.getSessionDir());
		const newPath = forkedManager.createBranchedSession(targetId);
		if (!newPath) throw new Error("Failed to create forked session");
		this.host.log.info("fork session", sessionId, { targetId, newPath });
		return this.host.openSession(newPath);
	}

	async recallMessage(
		sessionId: string,
		ref: { entryId?: string; text?: string; timestamp?: number },
	): Promise<{ text: string; images: ImageInput[] }> {
		const entry = this.host.requireSession(sessionId);
		if (entry.readOnly) throw new Error("Cannot recall in a read-only subagent transcript");
		if (entry.session.isStreaming || entry.session.isCompacting)
			throw new Error("Cannot recall while the agent is running or context is compacting");
		const manager = entry.session.sessionManager;
		const targetId = resolveRecallEntryId(manager, ref);
		const target = manager.getEntry(targetId) as Extract<SessionEntry, { type: "message" }>;
		const message = target.message as RawMessage;
		const sourceText = blockText(message.content);
		const invocation = parseExpandedSkillInvocation(sourceText);
		const text = invocation ? formatSkillCommand(invocation) : sourceText;
		const images = blockImages(message.content);
		if (manager.getLeafId() === targetId) {
			if (target.parentId) manager.branch(target.parentId);
			else manager.resetLeaf();
			entry.session.refreshContext();
		} else {
			const result = await entry.session.navigateTree(targetId);
			if (result.cancelled) throw new Error("Recall was cancelled by an extension");
		}
		manager.appendCustomEntry(SessionMessageService.RECALLED_MARKER_TYPE, {
			recalledEntryId: targetId,
		});
		const file = manager.getSessionFile();
		if (file) this.persistedCache.invalidate(file);
		this.host.log.info("recall message", sessionId, { targetId });
		return { text, images };
	}

	appendCustomEntry(sessionId: string, customType: string, data?: unknown): void {
		const entry = this.host.registry.get(sessionId);
		if (entry && !entry.readOnly) {
			entry.session.sessionManager.appendCustomEntry(customType, data);
			const file = entry.session.sessionManager.getSessionFile();
			if (file) this.persistedCache.invalidate(file);
		}
	}
}

function mergeRawByTimestamp(base: RawMessage[], extra: RawMessage[]): RawMessage[] {
	const out: RawMessage[] = [];
	let i = 0;
	let j = 0;
	const sorted = [...extra].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
	while (i < base.length || j < sorted.length) {
		const a = base[i];
		const b = sorted[j];
		if (a === undefined) {
			if (b !== undefined) out.push(b);
			j++;
		} else if (b === undefined || (a.timestamp ?? 0) <= (b.timestamp ?? 0)) {
			out.push(a);
			i++;
		} else {
			out.push(b);
			j++;
		}
	}
	return out;
}
