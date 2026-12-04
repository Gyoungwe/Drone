export const SUBSCRIPTION_CUSTOM_TYPE = "channel-subs";

export interface SubsPayload {
	topics: string[];
}

export function buildSubsPayload(topics: Iterable<string>): SubsPayload {
	return { topics: [...topics].sort() };
}

/**
 * 从会话 entries 恢复订阅集：取最后一条 `channel-subs` custom entry（last-wins）。
 * 非法形态容错跳过，绝不 throw。
 */
export function restoreSubscriptions(entries: unknown): Set<string> {
	let result: string[] = [];
	try {
		if (!Array.isArray(entries)) return new Set(result);
		for (const entry of entries) {
			const e = entry as {
				type?: string;
				customType?: string;
				data?: { topics?: unknown };
			};
			if (e?.type !== "custom" || e?.customType !== SUBSCRIPTION_CUSTOM_TYPE) continue;
			const topics = e?.data?.topics;
			if (!Array.isArray(topics)) continue;
			result = topics.filter((t): t is string => typeof t === "string" && t.length > 0);
		}
	} catch {
		// 容错：恢复失败 = 空订阅
	}
	return new Set(result);
}
