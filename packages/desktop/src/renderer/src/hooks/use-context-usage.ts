import type { ContextBreakdown, ContextUsageInfo, PiApi } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../api";
import { subscribeSessionEvent } from "../lib/pi-events";
import { isDraftSessionId } from "../stores/sessions";
import { createContextUsageRefresh } from "./context-usage-refresh";

/** 上下文只在这 7 种事件之后变化；流式输出过程中不刷新，也不轮询。 */
export const CONTEXT_REFRESH_EVENTS: ReadonlySet<string> = new Set([
	"message_end",
	"tool_execution_end",
	"turn_end",
	"agent_settled",
	"compaction_end",
	"auto_compaction_end",
	"session_info_changed",
]);

type ContextReader<T> = (pi: PiApi, sessionId: string) => Promise<T | null>;

/** 按会话读一份上下文数据，在刷新事件后重读；丢弃旧会话与乱序的响应。 */
function useContextRefresh<T>(sessionId: string | null, read: ContextReader<T>): T | null {
	const [data, setData] = useState<{ id: string; value: T | null } | null>(null);
	useEffect(() => {
		if (!sessionId || isDraftSessionId(sessionId)) return;
		const reader = createContextUsageRefresh(
			() => read(getPi(), sessionId),
			(value) => setData({ id: sessionId, value }),
		);
		void reader.refresh();
		const off = subscribeSessionEvent(({ sessionId: sid, event }) => {
			if (sid === sessionId && CONTEXT_REFRESH_EVENTS.has(event.type)) void reader.refresh();
		});
		return () => {
			reader.dispose();
			off();
		};
	}, [sessionId, read]);
	return sessionId && !isDraftSessionId(sessionId) && data?.id === sessionId ? data.value : null;
}

const readUsage: ContextReader<ContextUsageInfo> = (pi, id) => pi.getContextUsage(id);
const readBreakdown: ContextReader<ContextBreakdown> = (pi, id) => pi.getContextBreakdown(id);

/** SDK context estimates, not cumulative usage. */
export function useContextUsage(sessionId: string | null): ContextUsageInfo | null {
	return useContextRefresh(sessionId, readUsage);
}

/** 上下文分项构成（T734）；只带标题与 token 数，原文另用 getContextSegment 按段取。 */
export function useContextBreakdown(sessionId: string | null): ContextBreakdown | null {
	return useContextRefresh(sessionId, readBreakdown);
}
