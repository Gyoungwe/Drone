import { buildChatRows, groupProcessRows, type ProcessSegment } from "@drone/shared";
import { useMemo } from "react";
import { useT } from "../../i18n";
import { useAskCountsStore } from "../../stores/ask-counts";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { toPermissionView } from "../permission-view";
import { useHostPromptStore } from "./host-prompt";
import { deriveRun, type RunModel } from "./process-model";

/** 当前会话待你确认的事项标题：系统授权对话框（插件任务授权）> 权限请求（动作 · 对象）> 提问；没有返回 undefined */
export function useWaitingTitle(sessionId: string | null): string | undefined {
	const t = useT();
	const permission = useTranscriptStore((s) =>
		sessionId ? s.bySession[sessionId]?.pendingPermissions?.[0] : undefined,
	);
	const asks = useAskCountsStore((s) => (sessionId ? (s.bySession[sessionId] ?? 0) : 0));
	const hostPrompt = useHostPromptStore((s) => (s.open ? s.title : null));
	if (hostPrompt) return hostPrompt;
	if (permission) {
		const view = toPermissionView(permission);
		const action = view.heading ?? t(`workbench.v2Popup.action.${view.action}`);
		return view.subject ? `${action} · ${view.subject}` : action;
	}
	return asks > 0 ? t("message.v2.state.waiting") : undefined;
}

/**
 * 会话页的「本轮」：与消息流同一条行管线（buildChatRows → groupProcessRows）取最后一个过程段，
 * 推出本轮模型（步骤 / 状态 / 进度 / 产物）；本轮在运行且有待确认事项时为「等你定」。没有过程段返回 null。
 */
export function useConversationRun(sessionId: string | null): {
	run: RunModel | null;
	segment: ProcessSegment | null;
} {
	const transcript = useTranscriptStore((s) => selectTranscript(s, sessionId));
	const waitingTitle = useWaitingTitle(sessionId);
	return useMemo(() => {
		const grouped = groupProcessRows(buildChatRows(transcript, String(sessionId), Date.now()));
		const segment = grouped.findLast((row): row is ProcessSegment => row.kind === "process") ?? null;
		return { segment, run: segment ? deriveRun(segment, waitingTitle) : null };
	}, [transcript, sessionId, waitingTitle]);
}
