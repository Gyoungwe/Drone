import { buildLlmUiError, isUserAbortError, type UiError } from "../errors";
import { isStoppedTurn } from "../run-state";
import type { SessionMessage } from "../session";
import { newSubagentKey, newToolKey } from "./helpers";
import type { UIMessage, UIToolCall } from "./types";

type SessionEvent = NonNullable<Extract<UIMessage, { kind: "system" }>["sessionEvent"]>;

function parseSessionEvent(raw: string | undefined): SessionEvent | null {
	try {
		const value: unknown = JSON.parse(raw ?? "");
		if (!value || typeof value !== "object") return null;
		const event = value as Record<string, unknown>;
		if (event.type === "compaction" && typeof event.tokensBefore === "number") {
			return typeof event.summary === "string"
				? { type: "compaction", summary: event.summary, tokensBefore: event.tokensBefore }
				: null;
		}
		if (
			event.type === "model_change" &&
			typeof event.provider === "string" &&
			typeof event.model === "string"
		) {
			return { type: "model_change", provider: event.provider, model: event.model };
		}
		if (event.type === "context_edit" && typeof event.removed === "boolean") {
			return { type: "context_edit", removed: event.removed };
		}
		return null;
	} catch {
		return null;
	}
}

/** 历史消息 → UI 消息（打开历史会话时回放；backend 已按 entryId 配对、正文/工具拆分） */
export function messagesToUIMessages(messages: SessionMessage[]): UIMessage[] {
	const ui: UIMessage[] = [];
	// 连续 error assistant（SDK 重试轮在 jsonl 里是连续的，中间无其他消息——实测 V2 场景 1 user + 3
	// 条 assistant(error)）只留最后一张卡；遇到任何非 error 消息或流结束先落卡（与 live 的
	// agent_end willRetry 判定语义一致，决策 D1）。
	let pendingError: UiError | null = null;
	let pendingErrorCount = 0;
	const flushError = (recovered = false) => {
		if (!pendingError) return;
		if (recovered && pendingErrorCount > 1) {
			ui.push({
				kind: "system",
				id: `retry-${ui.length}`,
				text: "",
				timestamp: pendingError.timestamp,
				sessionEvent: {
					type: "service_retry",
					count: pendingErrorCount,
					summary: pendingError.detail,
				},
			});
		} else {
			ui.push({
				kind: "error" as const,
				id: `e${ui.length}`,
				text: "",
				timestamp: pendingError.timestamp,
				error: pendingError,
			});
		}
		pendingError = null;
		pendingErrorCount = 0;
	};
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i];
		if (!m) continue;
		const id = `h${i}`;
		if (m.role === "assistant" && m.hostStatus && m.stopReason === "session_event") {
			flushError();
			const event = parseSessionEvent(m.errorMessage);
			if (event) ui.push({ kind: "system", id, text: "", timestamp: m.timestamp, sessionEvent: event });
			continue;
		}
		if (m.role === "image") {
			flushError();
			ui.push({ kind: "image", id, images: m.images, paths: m.paths, timestamp: m.timestamp });
			continue;
		}
		if (m.role === "subagent") {
			flushError();
			ui.push({
				kind: "subagent",
				id,
				runs: m.runs.map((run) => ({ ...run, key: newSubagentKey() })),
				timestamp: m.timestamp,
			});
			continue;
		}
		if (m.role === "botProposal") {
			flushError();
			ui.push({ kind: "botProposal", id, proposal: m.proposal, timestamp: m.timestamp });
			continue;
		}
		if (m.role === "user") {
			flushError();
			const text = m.text;
			const sourceText = m.sourceText;
			if (m.skill || text || m.images.length > 0) {
				ui.push({
					kind: "user",
					id,
					text,
					images: m.images,
					timestamp: m.timestamp,
					entryId: m.entryId,
					skill: m.skill,
					...(sourceText !== undefined ? { sourceText } : {}),
				});
			}
			continue;
		}
		const text = m.text;
		const sourceText = m.sourceText;
		const tools: UIToolCall[] = m.tools.map((tool) => ({
			key: tool.id || newToolKey(),
			...(tool.blockIndex !== undefined ? { blockIndex: tool.blockIndex } : {}),
			id: tool.id,
			name: tool.name,
			args: tool.args,
			output: tool.output,
			...(tool.diff ? { diff: tool.diff } : {}),
			...(tool.endedAt !== undefined ? { endedAt: tool.endedAt } : {}),
			...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}),
			...(tool.details !== undefined ? { details: tool.details } : {}),
			state: tool.isError ? "error" : "done",
		}));
		const assistant: UIMessage = {
			kind: "assistant",
			...(m.hostStatus ? { hostStatus: true } : {}),
			...(m.taskView ? { taskView: m.taskView } : {}),
			...(m.route ? { route: m.route } : {}),
			...(m.contextRecall ? { contextRecall: m.contextRecall } : {}),
			...(m.cycleId ? { cycleId: m.cycleId } : {}),
			...(m.usage ? { usage: m.usage } : {}),
			...(m.progress ? { progress: m.progress } : {}),
			id,
			text,
			thinking: m.thinking,
			tools,
			timestamp: m.timestamp,
			entryId: m.entryId,
			...(sourceText !== undefined ? { sourceText } : {}),
			...(isStoppedTurn(m.stopReason, m.errorMessage) ? { stopped: true } : {}),
		};
		// 错误轮：partial 正文照常展示（保留），错误卡挂起——连续错误轮合并，非 error 消息或流结束才落卡
		if (
			m.stopReason === "error" &&
			typeof m.errorMessage === "string" &&
			m.errorMessage.length > 0 &&
			// 用户主动中断的取消错误（SDK 标成 error）不产卡——与 reducer live 判定同一份排除
			!isUserAbortError(m.errorMessage)
		) {
			pendingError = buildLlmUiError(m.errorMessage, m.timestamp);
			pendingErrorCount += 1;
			if (text.trim().length > 0 || m.thinking.length > 0 || tools.length > 0 || m.usage || m.progress)
				ui.push(assistant);
			continue;
		}
		flushError(true);
		ui.push(assistant);
		if (isStoppedTurn(m.stopReason, m.errorMessage)) {
			ui.push({
				kind: "system",
				id: `${id}:aborted`,
				text: "",
				timestamp: m.timestamp,
				sessionEvent: { type: "aborted" },
			});
		}
	}
	flushError();
	return ui;
}
