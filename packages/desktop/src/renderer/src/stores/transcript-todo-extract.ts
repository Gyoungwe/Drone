import type { SessionEvent, TodoItem, UIMessage } from "@drone/shared";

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
export function extractTodosFromEvent(event: SessionEvent): TodoItem[] | null {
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
export function extractTodosFromMessages(messages: readonly UIMessage[]): TodoItem[] | null {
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
