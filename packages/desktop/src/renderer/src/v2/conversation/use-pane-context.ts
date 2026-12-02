import { collectDeliveries } from "@drone/shared";
import { useMemo } from "react";
import { useSessionsStore } from "../../stores/sessions";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";

/**
 * 右侧栏的会话上下文：工作目录、本会话交付过的文件、任务清单（来自会话记录）。
 * 说明文件、记忆与上传的图片在「上下文」页的分项里（ContextView，宿主算）。
 */
export function usePaneContext() {
	const sessionId = useSessionsStore((s) => s.activeSessionId);
	const cwd = useSessionsStore((s) => s.cwd);
	const transcript = useTranscriptStore((s) => selectTranscript(s, sessionId));
	const deliveries = useMemo(() => collectDeliveries(transcript.messages), [transcript.messages]);
	return { cwd, todos: transcript.todos, deliveries };
}
