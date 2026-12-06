import {
	BOT_PROPOSAL_CUSTOM_TYPE,
	CONTEXT_RECALL_CUSTOM_TYPE,
	contextRecallDisplay,
	routeHintDisplay,
	type SessionMessage,
	SUBAGENT_DISPATCH_CUSTOM_TYPE,
	SUBAGENT_RESULT_CUSTOM_TYPE,
	taskStatusDisplay,
} from "@drone/shared";
import type { RawMessage } from "./messages";

const CUSTOM_ENTRY_TYPES = new Set<string>([
	SUBAGENT_DISPATCH_CUSTOM_TYPE,
	SUBAGENT_RESULT_CUSTOM_TYPE,
	BOT_PROPOSAL_CUSTOM_TYPE,
	CONTEXT_RECALL_CUSTOM_TYPE,
]);

type CustomEntryLike = { type: string; customType?: unknown; data?: unknown; timestamp?: string };

/** 将已登记的 custom session entry（子代理派发/结果、Bot 提议、首轮上下文召回）转为 RawMessage。 */
export function customEntryRawMessage(entry: CustomEntryLike): RawMessage | null {
	if (entry.type !== "custom" || typeof entry.customType !== "string") return null;
	if (!CUSTOM_ENTRY_TYPES.has(entry.customType)) return null;
	const parsedTs = entry.timestamp ? new Date(entry.timestamp).getTime() : Number.NaN;
	return {
		role: "custom",
		customType: entry.customType,
		details: entry.data,
		timestamp: Number.isFinite(parsedTs) ? parsedTs : Date.now(),
	};
}

/** 将 taskStatus / routeHint / contextRecall 转为无正文元数据 assistant 消息。 */
export function customAssistantMessage(
	raw: RawMessage,
): Extract<SessionMessage, { role: "assistant" }> | null {
	const report = taskStatusDisplay(raw);
	const route = report ? null : routeHintDisplay(raw);
	const recall = report || route ? null : contextRecallDisplay(raw);
	const ts = report?.timestamp ?? route?.timestamp ?? recall?.timestamp;
	if (ts === undefined) return null;
	return {
		role: "assistant",
		text: report?.text ?? "",
		thinking: "",
		tools: [],
		images: [],
		timestamp: ts,
		...(report
			? { hostStatus: true as const, ...(report.taskView ? { taskView: report.taskView } : {}) }
			: {}),
		...(route ? { route: route.route } : {}),
		...(recall ? { contextRecall: recall.recall } : {}),
	};
}
