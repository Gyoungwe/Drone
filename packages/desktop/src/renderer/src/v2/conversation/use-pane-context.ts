import { collectDeliveries } from "@drone/shared";
import { useMemo } from "react";
import { useSessionsStore } from "../../stores/sessions";
import { selectTranscript, type UIMessage, useTranscriptStore } from "../../stores/transcript";

function extractFilteredSystemEvents(messages: readonly UIMessage[]): string[] {
	const events: string[] = [];
	for (const message of messages) {
		if (message.kind !== "system" || message.compact || message.askReceipt) continue;
		if (message.evaporated) {
			events.push(`evaporated:${message.evaporated.count}`);
		} else if (message.mutex) {
			events.push(message.mutex.tools.join(", "));
		} else if (message.text.trim()) {
			events.push(message.text.trim());
		}
	}
	return events;
}

/**
 * 右侧栏的会话上下文：工作目录、本会话交付过的文件、任务清单、已静默过滤的系统事件。
 */
export function usePaneContext() {
	const sessionId = useSessionsStore((s) => s.activeSessionId);
	const cwd = useSessionsStore((s) => s.cwd);
	const transcript = useTranscriptStore((s) => selectTranscript(s, sessionId));
	const deliveries = useMemo(() => collectDeliveries(transcript.messages), [transcript.messages]);
	const filteredEvents = useMemo(
		() => extractFilteredSystemEvents(transcript.messages),
		[transcript.messages],
	);
	return {
		cwd,
		todos: transcript.todos,
		deliveries,
		filteredEvents,
		messageCount: transcript.messages.length,
		isStreaming: transcript.phase === "streaming",
	};
}
