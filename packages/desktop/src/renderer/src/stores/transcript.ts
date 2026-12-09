import type {
	PendingQueueItem,
	SessionEvent,
	PermissionRequest as SharedPermissionRequest,
	TodoItem,
} from "@drone/shared";
import {
	emptyTranscript,
	reduceEvent,
	type SessionTranscriptState,
	type UIMessage,
	type UIToolCall,
} from "@drone/shared";
import { create } from "zustand";
import { emitTurnSettled } from "../lib/turn-settled";

const TODO_TOOL_NAMES = new Set(["todo", "write_todos", "todo_write", "task_plan"]);

function normalizeTodoStatus(raw: unknown, doneFlag?: unknown): TodoItem["status"] {
	if (typeof raw === "string") {
		const lower = raw.trim().toLowerCase();
		if (lower === "completed" || lower === "done" || lower === "finished") return "completed";
		if (lower === "in_progress" || lower === "active" || lower === "running" || lower === "doing") {
			return "in_progress";
		}
	}
	if (doneFlag === true) return "completed";
	return "pending";
}

function parseTodoItem(raw: unknown): TodoItem | null {
	if (typeof raw === "string") {
		const content = raw.trim();
		return content ? { content, status: "pending" } : null;
	}
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Record<string, unknown>;
	const textCandidate = rec.content ?? rec.title ?? rec.text ?? rec.label ?? rec.name;
	if (typeof textCandidate !== "string" || !textCandidate.trim()) return null;
	return {
		content: textCandidate.trim(),
		status: normalizeTodoStatus(rec.status, rec.done ?? rec.completed),
	};
}

function parseTodoArray(list: unknown): TodoItem[] | null {
	if (!Array.isArray(list)) return null;
	const items: TodoItem[] = [];
	for (const entry of list) {
		const parsed = parseTodoItem(entry);
		if (parsed) items.push(parsed);
	}
	if (list.length > 0 && items.length === 0) return null;
	return items;
}

/** 从 todo / write_todos / todo_write / task_plan 的参数或 details 中提取任务列表 */
function extractTodosFromPayload(payload: unknown): TodoItem[] | null {
	if (Array.isArray(payload)) return parseTodoArray(payload);
	if (!payload || typeof payload !== "object") return null;
	const rec = payload as Record<string, unknown>;
	for (const key of ["todos", "items", "tasks", "milestones"] as const) {
		if (Array.isArray(rec[key])) return parseTodoArray(rec[key]);
	}
	if (rec.task && typeof rec.task === "object") {
		const nested = rec.task as Record<string, unknown>;
		if (Array.isArray(nested.milestones)) return parseTodoArray(nested.milestones);
		if (Array.isArray(nested.todos)) return parseTodoArray(nested.todos);
	}
	return null;
}

function isTodoToolName(name: unknown): boolean {
	return typeof name === "string" && TODO_TOOL_NAMES.has(name.trim().toLowerCase());
}

/** 实时流事件中乐观提取任务列表（含 toolcall_end / tool_execution_start / update / end） */
function extractTodosFromEvent(event: SessionEvent): TodoItem[] | null {
	const raw = event as Record<string, unknown>;
	if (event.type === "message_update") {
		const ame = raw.assistantMessageEvent as Record<string, unknown> | undefined;
		if (ame?.type === "toolcall_end") {
			const tc = ame.toolCall as Record<string, unknown> | undefined;
			if (isTodoToolName(tc?.name)) return extractTodosFromPayload(tc?.arguments);
		}
		return null;
	}
	if (
		event.type !== "tool_execution_start" &&
		event.type !== "tool_execution_update" &&
		event.type !== "tool_execution_end"
	) {
		return null;
	}
	if (!isTodoToolName(raw.toolName)) return null;
	if (event.type === "tool_execution_end" && raw.isError === true) return null;
	const result = (raw.result ?? raw.partialResult) as Record<string, unknown> | undefined;
	return (
		extractTodosFromPayload(result?.details) ??
		extractTodosFromPayload(result) ??
		extractTodosFromPayload(raw.args ?? raw.arguments)
	);
}

/** 从历史消息流的最后一次任务工具调用回填 todos（后端 getTodos 返回空时的双保险） */
function extractTodosFromMessages(messages: readonly UIMessage[]): TodoItem[] | null {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (msg?.kind !== "assistant") continue;
		for (let j = msg.tools.length - 1; j >= 0; j -= 1) {
			const tool = msg.tools[j];
			if (!tool || tool.state === "error" || !isTodoToolName(tool.name)) continue;
			const fromDetails = extractTodosFromPayload(tool.details);
			if (fromDetails !== null) return fromDetails;
			if (tool.args) {
				try {
					const fromArgs = extractTodosFromPayload(JSON.parse(tool.args));
					if (fromArgs !== null) return fromArgs;
				} catch {
					// 非 JSON 参数摘要跳过
				}
			}
		}
	}
	return null;
}

export type { UIMessage, UIToolCall };

/** 跨进程完整请求（含 kind/sessionOnly）；App 订阅转发时缺省字段补齐 */
interface PermissionRequest extends SharedPermissionRequest {}

export interface SessionEntry extends SessionTranscriptState {
	pendingPermissions: PermissionRequest[];
}

const EMPTY_ENTRY: SessionEntry = { ...emptyTranscript(), pendingPermissions: [] };

interface TranscriptStore {
	bySession: Record<string, SessionEntry>;
	/** isActiveViewing：事件到达时该会话是否正被查看（活跃 tab 且 chat 视图），由调用方判定避免依赖 sessions store */
	applyEvent: (sessionId: string, event: SessionEvent, opts?: { isActiveViewing?: boolean }) => void;
	/** 乐观置 agent 运行状态（发送消息后立即置 true，失败/结束后置 false 修正） */
	markAgentActive: (sessionId: string, active: boolean) => void;
	/** 清除完成未读标记（切到该会话/回到 chat 视图时调用） */
	markCompletionSeen: (sessionId: string) => void;
	addPermission: (sessionId: string, req: PermissionRequest) => void;
	resolvePermission: (sessionId: string, requestId: string) => void;
	resetSession: (sessionId: string) => void;
	/** 追加一条仅 UI 的系统行（P9 问询回执） */
	appendAskReceipt: (sessionId: string, summary: string, waitedMs: number) => void;
	/** 打开历史会话时回放已有消息（不触发 reducer 事件流） */
	loadHistory: (sessionId: string, messages: UIMessage[]) => void;
	/** 直接设置排队中的 followUp（打开/切换会话时从 backend 拉初始值；运行中由 queue_update 事件驱动） */
	setFollowUpQueue: (sessionId: string, queue: string[]) => void;
	/** 直接设置结构化待发送队列（打开/切换会话时从 backend 拉初始值；运行中由 queue_update 事件驱动） */
	setPendingMessages: (sessionId: string, items: PendingQueueItem[]) => void;
	/** 打开会话时从 backend 恢复任务列表（compaction 后 UI 面板数据源；仅写 todos，不动消息） */
	loadTodos: (sessionId: string, todos: TodoItem[]) => void;
}

export const useTranscriptStore = create<TranscriptStore>((set, get) => ({
	bySession: {},
	applyEvent: (sessionId, event, opts) => {
		const wasActive = get().bySession[sessionId]?.agentActive === true;
		set((state) => {
			const current = state.bySession[sessionId];
			const prev = current ?? emptyTranscript();
			const reduced = reduceEvent(prev, event);
			const optimisticTodos = extractTodosFromEvent(event);
			const next = optimisticTodos !== null ? { ...reduced, todos: optimisticTodos } : reduced;
			// 完成未读：agentActive true→false 且当时未被查看 → 置标记；重新开工 → 清除
			let unseenCompletion = prev.unseenCompletion;
			if (next.agentActive) unseenCompletion = false;
			else if (prev.agentActive && !opts?.isActiveViewing) unseenCompletion = true;
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...next,
						unseenCompletion,
						pendingPermissions: current?.pendingPermissions ?? [],
					},
				},
			};
		});
		// P11：回合结束（true→false）时后台通知 / 提示音
		if (wasActive && get().bySession[sessionId]?.agentActive === false) {
			emitTurnSettled(sessionId);
		}
	},
	markAgentActive: (sessionId, active) => {
		set((state) => {
			const current = state.bySession[sessionId];
			if (!current && !active) return state;
			const base = current ?? { ...emptyTranscript(), pendingPermissions: [] };
			return {
				bySession: {
					...state.bySession,
					// 乐观开工同时清未读；失败回滚 false 不算"完成"，不动未读标记
					[sessionId]: {
						...base,
						agentActive: active,
						unseenCompletion: active ? false : base.unseenCompletion,
					},
				},
			};
		});
	},
	markCompletionSeen: (sessionId) => {
		set((state) => {
			const current = state.bySession[sessionId];
			if (!current?.unseenCompletion) return state;
			return {
				bySession: {
					...state.bySession,
					[sessionId]: { ...current, unseenCompletion: false },
				},
			};
		});
	},
	addPermission: (sessionId, req) => {
		set((state) => {
			const current = state.bySession[sessionId];
			const existing = current?.pendingPermissions ?? [];
			if (existing.some((p) => p.id === req.id)) return state;
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...(current ?? emptyTranscript()),
						pendingPermissions: [...existing, req],
						phase: "awaiting_permission",
					},
				},
			};
		});
	},
	resolvePermission: (sessionId, requestId) => {
		set((state) => {
			const current = state.bySession[sessionId];
			if (!current) return state;
			const pendingPermissions = current.pendingPermissions.filter((p) => p.id !== requestId);
			return {
				bySession: {
					...state.bySession,
					[sessionId]: { ...current, pendingPermissions },
				},
			};
		});
	},
	appendAskReceipt: (sessionId, summary, waitedMs) => {
		set((state) => {
			const current = state.bySession[sessionId] ?? EMPTY_ENTRY;
			const receipt: UIMessage = {
				kind: "system",
				id: `ask-receipt-${Date.now()}-${current.messages.length}`,
				text: summary,
				timestamp: Date.now(),
				askReceipt: { summary, waitedMs },
			};
			return {
				bySession: {
					...state.bySession,
					[sessionId]: { ...current, messages: [...current.messages, receipt] },
				},
			};
		});
	},
	resetSession: (sessionId) => {
		set((state) => {
			if (!(sessionId in state.bySession)) return state;
			const next = { ...state.bySession };
			delete next[sessionId];
			return { bySession: next };
		});
	},
	loadHistory: (sessionId, messages) => {
		set((state) => {
			const current = state.bySession[sessionId];
			const notices =
				current?.messages.filter((message) => message.kind === "system" && !message.compact) ?? [];
			const mergedMessages = [...notices, ...messages];
			const backfilledTodos =
				current?.todos && current.todos.length > 0
					? current.todos
					: (extractTodosFromMessages(mergedMessages) ?? []);
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						messages: mergedMessages,
						streaming: null,
						phase: "idle",
						agentActive: false,
						unseenCompletion: false,
						compacting: false,
						followUpQueue: current?.followUpQueue ?? [],
						pendingMessages: current?.pendingMessages ?? [],
						// loadHistory 只换消息流（compaction 后对齐 pi 裁剪），todo 列表保留或从历史工具调用回填
						todos: backfilledTodos,
						// 错误卡派生自消息流本身，pending 状态不穿越回放
						pendingLlmError: null,
						retrying: null,
						modelWait: null,
						researchStatus: { agent: null, host: null },
						extensionStatuses: current?.extensionStatuses ?? {},
						pendingPermissions: current?.pendingPermissions ?? [],
					},
				},
			};
		});
	},
	setFollowUpQueue: (sessionId, queue) => {
		set((state) => {
			const current = state.bySession[sessionId];
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...(current ?? { ...EMPTY_ENTRY }),
						followUpQueue: queue,
					},
				},
			};
		});
	},
	setPendingMessages: (sessionId, items) => {
		set((state) => {
			const current = state.bySession[sessionId];
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...(current ?? { ...EMPTY_ENTRY }),
						pendingMessages: [...items],
						followUpQueue: items.filter((i) => i.kind === "followUp").map((i) => i.text),
					},
				},
			};
		});
	},
	loadTodos: (sessionId, todos) => {
		set((state) => {
			const current = state.bySession[sessionId];
			const resolved =
				todos.length > 0 ? todos : (extractTodosFromMessages(current?.messages ?? []) ?? todos);
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...(current ?? { ...EMPTY_ENTRY }),
						todos: resolved,
					},
				},
			};
		});
	},
}));

/** 读取某会话的 transcript（不存在时返回共享空态，引用稳定避免重渲染循环） */
export function selectTranscript(
	state: Pick<TranscriptStore, "bySession">,
	sessionId: string | null,
): SessionEntry {
	if (!sessionId) return EMPTY_ENTRY;
	return state.bySession[sessionId] ?? EMPTY_ENTRY;
}
