import {
	extractBotProposalMessage,
	type ImageInput,
	type SessionMessage,
	type SessionToolCall,
	SUBAGENT_DISPATCH_CUSTOM_TYPE,
	SUBAGENT_RESULT_CUSTOM_TYPE,
	subagentDispatchRecordFromUnknown,
	subagentResultRecordFromUnknown,
} from "@drone/shared";
import { parseSessionEntries, type SessionEntry, type SessionManager } from "../session-engine/sdk";
import { customAssistantMessage, customEntryRawMessage } from "./custom-entries";
import {
	appendAssistantMessage,
	appendUserMessage,
	applyToolResult,
	indexProgressStatuses,
	markAbortedPanelRuns,
	type PanelRunSlot,
	upsertPanelRun,
} from "./messages-convert";

/** pi 消息 → 中立 SessionMessage 的纯函数集（历史回放 / fork / recall / 导出共用）。 */

/** 消息 content 块（pi-ai 结构，仅读取所需字段） */
export interface ContentBlock {
	type: string;
	text?: string;
	thinking?: string;
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
	data?: string;
	mimeType?: string;
}

export interface RawMessage {
	role: string;
	content?: string | ContentBlock[];
	toolCallId?: string;
	isError?: boolean;
	timestamp?: number;
	details?: unknown;
	toolName?: string;
	customType?: string;
	stopReason?: string;
	errorMessage?: string;
}

const HOST_SESSION_EVENTS = new WeakSet<RawMessage>();

type SessionEventPayload = {
	type: "compaction" | "model_change" | "context_edit";
	model?: string;
	provider?: string;
	summary?: string;
	tokensBefore?: number;
	removed?: boolean;
};

function sessionEventMessage(entry: SessionEntry): RawMessage | null {
	const timestamp = Date.parse(entry.timestamp);
	let event: SessionEventPayload | null = null;
	if (entry.type === "compaction") {
		event = {
			type: "compaction",
			summary: entry.summary,
			tokensBefore: entry.tokensBefore,
		};
	} else if (entry.type === "model_change") {
		event = {
			type: "model_change",
			provider: entry.provider,
			model: entry.modelId,
		};
	} else if (entry.type === "context_edit") {
		event = { type: "context_edit", removed: entry.replacement === null };
	}
	if (!event) return null;
	const raw: RawMessage = {
		role: "custom",
		customType: "drone-session-event",
		timestamp,
		stopReason: "session_event",
		errorMessage: JSON.stringify(event),
	};
	HOST_SESSION_EVENTS.add(raw);
	return raw;
}

export function blockText(content: string | ContentBlock[] | undefined): string {
	if (typeof content === "string") return content;
	return (content ?? [])
		.filter((c) => c.type === "text" && c.text)
		.map((c) => c.text ?? "")
		.join("");
}

export function blockThinking(content: ContentBlock[] | undefined): string {
	return (content ?? [])
		.filter((c) => c.type === "thinking" && c.thinking)
		.map((c) => c.thinking ?? "")
		.join("");
}

export function blockToolCalls(
	content: ContentBlock[] | undefined,
): Array<{ tool: SessionToolCall; index: number }> {
	return (content ?? [])
		.map((c, index) => ({ c, index }))
		.filter(({ c }) => c.type === "toolCall" && c.id)
		.map(({ c, index }) => ({
			tool: {
				blockIndex: index,
				id: c.id ?? "",
				name: c.name ?? "tool",
				args: JSON.stringify(c.arguments ?? {}),
				output: "",
				isError: false,
			},
			index,
		}));
}

export function blockImages(content: string | ContentBlock[] | undefined): ImageInput[] {
	if (typeof content === "string") return [];
	return (content ?? [])
		.filter((c) => c.type === "image" && c.data)
		.map((c) => ({ data: c.data as string, mimeType: (c.mimeType as string) ?? "image/png" }));
}

/** 解析撤回目标 user entry：entryId 直接校验；否则按 text（+timestamp）从分支尾部向前匹配。 */
export function resolveRecallEntryId(
	sm: Pick<SessionManager, "getEntry" | "getBranch">,
	ref: { entryId?: string; text?: string; timestamp?: number },
): string {
	if (ref.entryId) {
		const e = sm.getEntry(ref.entryId);
		if (!e) throw new Error("Recall target message not found");
		if (e.type !== "message" || (e.message as RawMessage).role !== "user") {
			throw new Error("Recall target is not a user message");
		}
		return ref.entryId;
	}
	if (ref.text !== undefined || ref.timestamp !== undefined) {
		const branch = sm.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i];
			if (e?.type !== "message") continue;
			const m = e.message as RawMessage;
			if (m.role !== "user") continue;
			if (ref.timestamp !== undefined && m.timestamp !== ref.timestamp) continue;
			if (ref.text !== undefined && blockText(m.content) !== ref.text) continue;
			return e.id;
		}
	}
	throw new Error("Recall target message not found");
}

/** 解析 fork 目标 entry：entryId 直接校验；否则按正文文本从分支尾部向前匹配 assistant 消息 */
export function resolveForkEntryId(
	sm: Pick<SessionManager, "getEntry" | "getBranch">,
	ref: { entryId?: string; text?: string },
): string {
	if (ref.entryId) {
		const e = sm.getEntry(ref.entryId);
		if (e) {
			if (e.type !== "message" || (e.message as RawMessage).role !== "assistant") {
				throw new Error("Fork target is not an assistant message");
			}
			return ref.entryId;
		}
	}
	if (ref.text) {
		const branch = sm.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i];
			if (e?.type !== "message") continue;
			const m = e.message as RawMessage;
			if (m.role !== "assistant") continue;
			if (blockText(m.content) === ref.text) return e.id;
		}
	}
	throw new Error("Fork target message not found");
}

/** Optional history projection hook used by host boundaries before neutral normalization. */
export type RawMessageProjector = (messages: RawMessage[]) => RawMessage[];

/** 只读解析当前分支，不走可能迁移写盘的 SessionManager.open。 */
function readBranchAndRawMessages(content: string): {
	branch: SessionEntry[];
	raw: RawMessage[];
} {
	const entries = parseSessionEntries(content);
	const byId = new Map<string, SessionEntry>();
	for (const entry of entries) {
		if (entry.type !== "session") byId.set(entry.id, entry);
	}
	const branch: SessionEntry[] = [];
	let cursor = entries.at(-1);
	while (cursor && cursor.type !== "session") {
		branch.unshift(cursor);
		cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
	}
	const raw = branch.flatMap((entry): unknown[] => {
		if (entry.type === "message") return [entry.message];
		if (entry.type === "custom_message")
			return [{ ...entry, role: "custom", timestamp: new Date(entry.timestamp).getTime() }];
		const sessionEvent = sessionEventMessage(entry);
		if (sessionEvent) return [sessionEvent];
		const panel = customEntryRawMessage(entry);
		return panel ? [panel] : [];
	});
	return { branch, raw: raw as RawMessage[] };
}

export function readSessionMessagesFromContent(
	content: string,
	project?: RawMessageProjector,
	options?: ToSessionMessagesOptions,
): SessionMessage[] {
	const { branch, raw } = readBranchAndRawMessages(content);
	const messages = toSessionMessages(project ? project(raw) : raw, options);
	assignEntryIds(messages, branch);
	return messages;
}

export function subagentPanelRawMessages(branch: readonly SessionEntry[]): RawMessage[] {
	return branch.map(customEntryRawMessage).filter((message): message is RawMessage => message !== null);
}

export interface ToSessionMessagesOptions {
	liveSubagentRunIds?: ReadonlySet<string>;
	/** 若传入，则将 show_image 等展示型工具输出大图落盘至 `<mediaAgentDir>/drone/session-media/` */
	mediaAgentDir?: string;
}

/** pi 消息 → 中立 SessionMessage 列表。 */
export function toSessionMessages(
	rawMessages: readonly unknown[],
	options: ToSessionMessagesOptions = {},
): SessionMessage[] {
	const out: SessionMessage[] = [];
	const toolById = new Map<string, SessionToolCall>();
	const panelRuns = new Map<string, PanelRunSlot>();
	const raws = rawMessages as RawMessage[];
	const { progressByMessage, pairedStatuses } = indexProgressStatuses(raws);
	let responseIndex = 0;

	for (const raw of raws) {
		if (raw.role === "custom" && raw.customType === SUBAGENT_DISPATCH_CUSTOM_TYPE) {
			const record = subagentDispatchRecordFromUnknown(raw.details);
			for (const run of record?.runs ?? []) upsertPanelRun(out, panelRuns, run, raw.timestamp ?? Date.now());
			continue;
		}
		if (raw.role === "custom" && raw.customType === SUBAGENT_RESULT_CUSTOM_TYPE) {
			const record = subagentResultRecordFromUnknown(raw.details);
			if (record) {
				upsertPanelRun(
					out,
					panelRuns,
					{ ...record.run, contextState: record.run.followUp ? "delivered" : "none" },
					raw.timestamp ?? Date.now(),
				);
			}
			continue;
		}
		const botProposal = extractBotProposalMessage(raw);
		if (botProposal) {
			out.push({ role: "botProposal", ...botProposal });
			continue;
		}
		if (HOST_SESSION_EVENTS.has(raw)) {
			out.push({
				role: "assistant",
				hostStatus: true,
				cycleId: `response-${responseIndex++}`,
				text: "",
				thinking: "",
				tools: [],
				images: [],
				timestamp: raw.timestamp ?? Date.now(),
				stopReason: "session_event",
				...(typeof raw.errorMessage === "string" && raw.errorMessage.length > 0
					? { errorMessage: raw.errorMessage }
					: {}),
			});
			continue;
		}
		const customAssistant = customAssistantMessage(raw);
		if (customAssistant) {
			out.push(customAssistant);
			continue;
		}
		if (raw.role === "user") appendUserMessage(out, raw);
		else if (raw.role === "assistant") {
			appendAssistantMessage(out, raw, `response-${responseIndex++}`, toolById, progressByMessage.get(raw));
		} else if (raw.role === "toolResult")
			applyToolResult(out, raw, toolById, pairedStatuses, options.mediaAgentDir);
	}
	markAbortedPanelRuns(panelRuns, options.liveSubagentRunIds);
	return out;
}

export type EntryIdSource = { type: string; id?: string; message?: unknown };

/** 配对消息与会话树 entry id（assistant 供 fork 定位、user 供撤回定位）。 */
export function assignEntryIds(messages: SessionMessage[], branch: readonly EntryIdSource[]): void {
	const assistantByTimestamp = new Map<number, string[]>();
	const userByTimestamp = new Map<number, string[]>();
	for (const e of branch) {
		if (e.type !== "message" || typeof e.id !== "string" || !e.message) continue;
		const m = e.message as RawMessage;
		if (typeof m.timestamp !== "number") continue;
		const table = m.role === "assistant" ? assistantByTimestamp : m.role === "user" ? userByTimestamp : null;
		if (!table) continue;
		const queue = table.get(m.timestamp);
		if (queue) queue.push(e.id);
		else table.set(m.timestamp, [e.id]);
	}
	for (const message of messages) {
		if (message.role === "assistant") {
			if (!message.text || message.hostStatus) continue;
			const id = assistantByTimestamp.get(message.timestamp)?.shift();
			if (id) message.entryId = id;
			continue;
		}
		if (message.role === "user") {
			const id = userByTimestamp.get(message.timestamp)?.shift();
			if (id) message.entryId = id;
		}
	}
}

/** 历史回放步骤时长：以 assistant entry 落盘时间作为同轮各工具的 startedAt。 */
export function assignToolStartTimes(messages: SessionMessage[], branch: readonly SessionEntry[]): void {
	const endByTimestamp = new Map<number, number>();
	for (const e of branch) {
		if (e.type !== "message") continue;
		const m = e.message as RawMessage;
		if (m.role !== "assistant" || typeof m.timestamp !== "number") continue;
		const appended = e.timestamp ? Date.parse(e.timestamp) : Number.NaN;
		if (Number.isFinite(appended) && !endByTimestamp.has(m.timestamp))
			endByTimestamp.set(m.timestamp, appended);
	}
	for (const message of messages) {
		if (message.role !== "assistant" || message.tools.length === 0) continue;
		const start = endByTimestamp.get(message.timestamp);
		if (start === undefined) continue;
		for (const tool of message.tools) {
			if (tool.endedAt === undefined || tool.startedAt !== undefined) continue;
			const ms = tool.endedAt - start;
			if (ms >= 0 && ms < 86_400_000) tool.startedAt = start;
		}
	}
}
