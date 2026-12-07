import {
	ComputeContract,
	channelOf,
	ItemsContract,
	PermissionsContract,
	SessionsContract,
} from "@drone/shared";

export interface MobilePushNotification {
	tag: string;
	title: string;
	body: string;
	url: string;
}

const SESSION_EVENT_CHANNEL = channelOf(SessionsContract, "event");
const COMPUTE_JOB_UPDATED_CHANNEL = channelOf(ComputeContract, "jobUpdated");
const ASK_REQUEST_CHANNEL = channelOf(PermissionsContract, "askRequest");
const PERMISSION_REQUEST_CHANNEL = channelOf(PermissionsContract, "permissionRequest");
const ITEMS_CHANGED_CHANNEL = channelOf(ItemsContract, "changed");

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractComputePush(payload: unknown): MobilePushNotification | null {
	if (!isRecord(payload)) return null;
	// ComputeJobSchema uses `state` ("succeeded" | "failed" | "cancelled"); keep `status` compat fallback.
	const state = typeof payload.state === "string" ? payload.state : payload.status;
	if (state === "succeeded" || state === "completed") {
		return {
			tag: "compute-job-completed",
			title: "Drone",
			body: "计算集群作业已完成 / Compute job completed",
			url: "/?view=hub",
		};
	}
	if (state === "failed") {
		return {
			tag: "compute-job-failed",
			title: "Drone",
			body: "计算集群作业执行失败 / Compute job failed",
			url: "/?view=hub",
		};
	}
	if (state === "cancelled") {
		return {
			tag: "compute-job-cancelled",
			title: "Drone",
			body: "计算集群作业已取消 / Compute job cancelled",
			url: "/?view=hub",
		};
	}
	return null;
}

function extractItemsPush(payload: unknown): MobilePushNotification | null {
	if (!isRecord(payload)) return null;
	const item = isRecord(payload.item) ? payload.item : payload;
	const isNeedsYou =
		item.status === "needs_you" || payload.reason === "needs_you" || payload.reason === "item-needs-you";
	if (!isNeedsYou) return null;
	return {
		tag: "items-needs-you",
		title: "Drone",
		body: "有事项等待你拍板 / An item needs your decision",
		url: "/?view=inbox",
	};
}

/**
 * 将 Mobile Gateway 广播事件映射为严格脱敏的 Web Push 载荷。
 * 绝不包含 Vault 正文、文件内容、命令参数/输出或凭据，仅输出状态摘要与安全深链。
 */
export function extractPushNotificationFromBroadcast(
	channel: string,
	payload: unknown,
): MobilePushNotification | null {
	if (channel === SESSION_EVENT_CHANNEL) {
		if (!isRecord(payload) || !isRecord(payload.event)) return null;
		if (payload.event.type !== "agent_end" || payload.event.willRetry === true) return null;
		return {
			tag: "session-done",
			title: "Drone",
			body: "研究任务已完成 / Research task completed",
			url: "/?view=chat",
		};
	}
	if (channel === COMPUTE_JOB_UPDATED_CHANNEL) {
		return extractComputePush(payload);
	}
	if (channel === ASK_REQUEST_CHANNEL) {
		return {
			tag: "ask-user",
			title: "Drone",
			body: "有新的提问等待你确认 / A new question awaits your reply",
			url: "/?view=inbox",
		};
	}
	if (channel === PERMISSION_REQUEST_CHANNEL) {
		return {
			tag: "permission-request",
			title: "Drone",
			body: "有操作等待人工审批 / An action awaits your approval",
			url: "/?view=inbox",
		};
	}
	if (channel === ITEMS_CHANGED_CHANNEL) {
		return extractItemsPush(payload);
	}
	return null;
}

export interface PushEventThrottle {
	shouldSend(tag: string): boolean;
	reset(): void;
}

/** 按通知 tag 做轻量去重节流，防止短时事件风暴刷屏。 */
export function createPushEventThrottle(
	windowMs = 15_000,
	now: () => number = () => Date.now(),
): PushEventThrottle {
	const lastSent = new Map<string, number>();
	return {
		shouldSend(tag: string): boolean {
			const current = now();
			const prev = lastSent.get(tag);
			if (prev !== undefined && current - prev < windowMs) return false;
			if (lastSent.size > 64) {
				for (const [key, ts] of lastSent) {
					if (current - ts >= windowMs) lastSent.delete(key);
				}
			}
			lastSent.set(tag, current);
			return true;
		},
		reset(): void {
			lastSent.clear();
		},
	};
}
