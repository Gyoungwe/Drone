import { channelOf, DecisionModelContract, SessionsContract } from "@drone/shared";

const GET_DECISION_MODEL_SETTINGS_CHANNEL = channelOf(DecisionModelContract, "getDecisionModelSettings");
const LOCAL_LAYA_PROGRESS_CHANNEL = channelOf(DecisionModelContract, "localLayaProgress");
const GET_PENDING_QUEUE_CHANNEL = channelOf(SessionsContract, "getPendingQueue");
const GET_FOLLOW_UP_CHANNEL = channelOf(SessionsContract, "getFollowUpMessages");
const CLEAR_QUEUE_CHANNEL = channelOf(SessionsContract, "clearQueue");
const QUEUE_ACTION_CHANNEL = channelOf(SessionsContract, "queueAction");
const SESSION_EVENT_CHANNEL = channelOf(SessionsContract, "event");

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

const ABSOLUTE_AT_ATTACHMENT_RE = /@(?:\/[^\s]+|[A-Za-z]:[\\/][^\s]+)/g;

function sanitizeMobileQueueText(text: string): string {
	return text.replaceAll(ABSOLUTE_AT_ATTACHMENT_RE, "[attachment]");
}

function sanitizeStringArray(raw: unknown): unknown {
	return Array.isArray(raw) ? raw.map((s) => (typeof s === "string" ? sanitizeMobileQueueText(s) : s)) : raw;
}

function sanitizeMobilePendingItem(raw: unknown): unknown {
	if (!isPlainObject(raw)) return raw;
	const item: Record<string, unknown> = {
		id: raw.id,
		kind: raw.kind,
		pendingOrder: raw.pendingOrder,
		text: typeof raw.text === "string" ? sanitizeMobileQueueText(raw.text) : "",
		createdAt: raw.createdAt,
	};
	if (typeof raw.attachmentCount === "number" && raw.attachmentCount > 0) {
		item.attachmentCount = raw.attachmentCount;
	}
	return item;
}

/** 纯函数脱敏：避免经手机网关返回宿主机绝对路径（保留渲染所需的其余字段）。 */
export function redactMobileInvokeResult(channel: string, data: unknown): unknown {
	if (channel === GET_PENDING_QUEUE_CHANNEL && Array.isArray(data))
		return data.map(sanitizeMobilePendingItem);
	if (channel === GET_FOLLOW_UP_CHANNEL && Array.isArray(data)) return sanitizeStringArray(data);
	if (channel === CLEAR_QUEUE_CHANNEL && isPlainObject(data)) {
		return {
			...data,
			steering: sanitizeStringArray(data.steering),
			followUp: sanitizeStringArray(data.followUp),
		};
	}
	if (channel === QUEUE_ACTION_CHANNEL && isPlainObject(data)) {
		const next: Record<string, unknown> = { ...data };
		if (Array.isArray(data.pending)) next.pending = data.pending.map(sanitizeMobilePendingItem);
		if (typeof data.takenBackText === "string")
			next.takenBackText = sanitizeMobileQueueText(data.takenBackText);
		return next;
	}
	if (channel !== GET_DECISION_MODEL_SETTINGS_CHANNEL || !isPlainObject(data)) return data;
	const redacted: Record<string, unknown> = { ...data, localModelDir: null };
	if (isPlainObject(data.localLaya)) redacted.localLaya = { ...data.localLaya, modelDir: null };
	return redacted;
}

/** 纯函数脱敏：避免经手机网关广播或 512 重放环泄露宿主机绝对路径。 */
export function redactMobileBroadcastPayload(channel: string, payload: unknown): unknown {
	if (channel === LOCAL_LAYA_PROGRESS_CHANNEL && isPlainObject(payload)) {
		return { ...payload, modelDir: null };
	}
	if (channel === SESSION_EVENT_CHANNEL && isPlainObject(payload) && isPlainObject(payload.event)) {
		const ev = payload.event;
		if (ev.type === "queue_update") {
			return {
				...payload,
				event: {
					...ev,
					steering: sanitizeStringArray(ev.steering),
					followUp: sanitizeStringArray(ev.followUp),
					...(Array.isArray(ev.pendingMessages)
						? { pendingMessages: ev.pendingMessages.map(sanitizeMobilePendingItem) }
						: {}),
				},
			};
		}
	}
	return payload;
}
