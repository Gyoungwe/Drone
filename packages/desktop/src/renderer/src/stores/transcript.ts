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
import { extractTodosFromEvent, extractTodosFromMessages } from "./transcript-todo-extract";

const OPTIMISTIC_USER_PREFIX = "opt-user-";

/** 后端真实 user message_start 到达时，原地替换最早匹配的乐观用户消息，避免重复气泡。 */
function reconcileOptimisticUser(prev: readonly UIMessage[], next: UIMessage[]): UIMessage[] {
	if (next.length !== prev.length + 1) return next;
	const added = next.at(-1);
	if (added?.kind !== "user") return next;
	const exactIdx = prev.findIndex(
		(m) =>
			m.kind === "user" &&
			m.id.startsWith(OPTIMISTIC_USER_PREFIX) &&
			(m.text === added.text || m.text === added.sourceText),
	);
	const idx =
		exactIdx >= 0
			? exactIdx
			: prev.findIndex((m) => m.kind === "user" && m.id.startsWith(OPTIMISTIC_USER_PREFIX));
	if (idx < 0) return next;
	const merged = [...prev];
	merged[idx] = added;
	return merged;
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
	/** 发送普通消息前立即写入乐观用户消息并置 agentActive，消除主画布空窗 */
	appendOptimisticUserMessage: (
		sessionId: string,
		clientMessageId: string,
		text: string,
		images: import("@drone/shared").ImageInput[],
	) => void;
	/** prompt() 失败或被拒绝时回滚对应乐观用户消息，并按需复位 agentActive */
	rollbackOptimisticUserMessage: (sessionId: string, clientMessageId: string, revertActive?: boolean) => void;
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
			const reconciled =
				event.type === "message_start"
					? { ...reduced, messages: reconcileOptimisticUser(prev.messages, reduced.messages) }
					: reduced;
			const optimisticTodos = extractTodosFromEvent(event);
			const next = optimisticTodos !== null ? { ...reconciled, todos: optimisticTodos } : reconciled;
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
					[sessionId]: {
						...base,
						agentActive: active,
						unseenCompletion: active ? false : base.unseenCompletion,
					},
				},
			};
		});
	},
	appendOptimisticUserMessage: (sessionId, clientMessageId, text, images) => {
		set((state) => {
			const base = state.bySession[sessionId] ?? { ...emptyTranscript(), pendingPermissions: [] };
			const id = `${OPTIMISTIC_USER_PREFIX}${clientMessageId}`;
			if (base.messages.some((m) => m.id === id)) return state;
			const optimistic: UIMessage = { kind: "user", id, text, images: [...images], timestamp: Date.now() };
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...base,
						messages: [...base.messages, optimistic],
						agentActive: true,
						unseenCompletion: false,
						phase: base.phase === "idle" ? "streaming" : base.phase,
					},
				},
			};
		});
	},
	rollbackOptimisticUserMessage: (sessionId, clientMessageId, revertActive = true) => {
		set((state) => {
			const current = state.bySession[sessionId];
			if (!current) return state;
			const id = `${OPTIMISTIC_USER_PREFIX}${clientMessageId}`;
			const messages = current.messages.filter((m) => m.id !== id);
			const shouldRevert = revertActive && !current.streaming;
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...current,
						messages,
						agentActive: shouldRevert ? false : current.agentActive,
						phase: shouldRevert ? "idle" : current.phase,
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
