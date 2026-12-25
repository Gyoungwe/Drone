import {
	BOT_PROPOSAL_CUSTOM_TYPE,
	CHILD_WAKEUP_CUSTOM_TYPE,
	type ChildWakeupDetails,
	CONTEXT_RECALL_CUSTOM_TYPE,
	childWakeupDetailsFromUnknown,
	contextRecallDisplay,
	routeHintDisplay,
	type SessionMessage,
	SUBAGENT_DISPATCH_CUSTOM_TYPE,
	SUBAGENT_RESULT_CUSTOM_TYPE,
	taskStatusDisplay,
} from "@drone/shared";
import type { RawMessage } from "./messages";

export const RECEIPT_TYPE = "drone:subbot-receipt/v1";
export const DISPATCH_RESULT_TYPE = "pi-bots.dispatch-result";
export const ARTIFACT_COMMENTS_REF_TYPE = "drone:artifact-comments-ref/v1";
export const CAPABILITY_LOADED_TYPE = "drone:capability/loaded/v1";
export const receiptEntries = new WeakMap<object, unknown>();
export const dispatchResultEntries = new WeakMap<object, unknown>();
export const commentRefEntries = new WeakMap<object, unknown>();
export const childWakeupEntries = new WeakMap<object, ChildWakeupDetails>();
export const capabilityLoadedEntries = new WeakMap<object, unknown>();

const CUSTOM_ENTRY_TYPES = new Set<string>([
	RECEIPT_TYPE,
	ARTIFACT_COMMENTS_REF_TYPE,
	CAPABILITY_LOADED_TYPE,
	SUBAGENT_DISPATCH_CUSTOM_TYPE,
	SUBAGENT_RESULT_CUSTOM_TYPE,
	BOT_PROPOSAL_CUSTOM_TYPE,
	CONTEXT_RECALL_CUSTOM_TYPE,
]);

type CustomEntryLike = { type: string; customType?: unknown; data?: unknown; timestamp?: string };

/** 将已登记的 custom session entry（子代理派发/结果、Bot 提议、首轮上下文召回、结构化回执）转为 RawMessage。 */
export function customEntryRawMessage(entry: CustomEntryLike): RawMessage | null {
	if (entry.type !== "custom" || typeof entry.customType !== "string") return null;
	if (!CUSTOM_ENTRY_TYPES.has(entry.customType)) return null;
	const parsedTs = entry.timestamp ? new Date(entry.timestamp).getTime() : Number.NaN;
	const message: RawMessage = {
		role: "custom",
		customType: entry.customType,
		details: entry.data,
		timestamp: Number.isFinite(parsedTs) ? parsedTs : Date.now(),
	};
	if (entry.customType === RECEIPT_TYPE) receiptEntries.set(message, entry.data);
	if (entry.customType === ARTIFACT_COMMENTS_REF_TYPE) commentRefEntries.set(message, entry.data);
	if (entry.customType === CAPABILITY_LOADED_TYPE) capabilityLoadedEntries.set(message, entry.data);
	return message;
}

function createHostMarker(timestamp: number): Extract<SessionMessage, { role: "assistant" }> {
	return {
		role: "assistant",
		hostStatus: true,
		text: "",
		thinking: "",
		tools: [],
		images: [],
		timestamp,
	};
}

/** 将 taskStatus / routeHint / contextRecall / receipt / dispatch-result 转为无正文元数据 assistant 消息。 */
export function customAssistantMessage(
	raw: RawMessage,
): Extract<SessionMessage, { role: "assistant" }> | null {
	if (receiptEntries.has(raw)) {
		const marker = createHostMarker(raw.timestamp ?? 0);
		receiptEntries.set(marker, receiptEntries.get(raw));
		return marker;
	}
	if (commentRefEntries.has(raw)) {
		const marker = createHostMarker(raw.timestamp ?? 0);
		commentRefEntries.set(marker, commentRefEntries.get(raw));
		return marker;
	}
	if (
		capabilityLoadedEntries.has(raw) ||
		(raw.role === "custom" && raw.customType === CAPABILITY_LOADED_TYPE && raw.details !== undefined)
	) {
		const marker = createHostMarker(raw.timestamp ?? 0);
		capabilityLoadedEntries.set(marker, capabilityLoadedEntries.get(raw) ?? raw.details);
		return marker;
	}
	if (
		raw.role === "custom" &&
		raw.customType === DISPATCH_RESULT_TYPE &&
		raw.details &&
		typeof raw.details === "object"
	) {
		const marker = createHostMarker(raw.timestamp ?? 0);
		dispatchResultEntries.set(marker, raw.details);
		return marker;
	}
	if (raw.role === "custom" && raw.customType === CHILD_WAKEUP_CUSTOM_TYPE) {
		const details = childWakeupDetailsFromUnknown(raw.details);
		if (details) {
			const marker = createHostMarker(raw.timestamp ?? 0);
			childWakeupEntries.set(marker, details);
			return marker;
		}
	}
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
