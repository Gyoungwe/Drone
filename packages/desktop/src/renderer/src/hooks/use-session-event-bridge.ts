import type { SessionEvent, TrustRequest } from "@drone/shared";
import { useEffect } from "react";
import { getPi } from "../api";
import { subscribeSessionEvent } from "../lib/pi-events";
import { EventConflator } from "../stores/event-conflator";
import { useSessionsStore } from "../stores/sessions";
import { useSubagentSessionsStore } from "../stores/subagent-sessions";
import { useSubagentsStore } from "../stores/subagents";
import { pushToast } from "../stores/toasts";
import { useTranscriptStore } from "../stores/transcript";
import { useUiStore } from "../stores/ui";
import { shouldSuppressExtensionNotice } from "../v2/extension-notice";

/**
 * 会话事件桥：把 main 转发的事件流接进 renderer stores（App 装配层专用 hook）。
 * 流式 delta 按帧合流（见 stores/event-conflator.ts）：store 提交频率 ≤ 1 次/帧，
 * 边界事件（message_start/end、toolcall_start/end、turn_end、agent_end…）先冲刷挂起增量
 * 再立即应用，顺序与逐条转发完全一致。isActiveViewing 在应用时刻取值：延迟至多一帧且
 * 该标记只在 agentActive 翻转的边界事件上生效（不经过合流），语义不变。
 */
export function useSessionEventBridge({
	onTrustRequest,
}: {
	onTrustRequest: (req: TrustRequest) => void;
}): void {
	useEffect(() => {
		const pi = getPi();
		const conflator = new EventConflator({
			apply: (sessionId, event) => {
				const activeSessionId = useSessionsStore.getState().activeSessionId;
				const activeChildView = useSubagentSessionsStore.getState().activeView;
				const viewingChild =
					activeChildView?.childSessionId === sessionId &&
					activeChildView.parentSessionId === activeSessionId;
				useTranscriptStore.getState().applyEvent(sessionId, event, {
					// 正被查看（活跃 tab 或当前打开的附属子会话，且在 chat 视图）的会话完成时不打未读标记
					isActiveViewing:
						(activeSessionId === sessionId || viewingChild) && useUiStore.getState().view === "chat",
				});
			},
		});
		const offEvent = subscribeSessionEvent(
			({ sessionId, event }: { sessionId: string; event: SessionEvent }) => {
				if (event.type === "extension_notification") {
					if (useSessionsStore.getState().activeSessionId !== sessionId) return;
					if (shouldSuppressExtensionNotice(event.message, event.severity)) return;
					pushToast(event.severity, "toast.extensionNotification", event.message);
					return;
				}
				if (event.type === "session_info_changed") {
					useSessionsStore.getState().updateSessionName(sessionId, event.name);
					return; // 会话名走 sessions store；reducer 对该类型本就无操作
				}
				// 面板派发运行：面板 store 直接落（列表 / 徽标 / 审批归因），同时进 reducer 维护聊天里的派发行
				if (event.type === "subagent_run") useSubagentsStore.getState().applyRun(sessionId, event.run);
				// T924c：pi-bots 活体子会话生命周期投影（runId + revision 单调合并）
				if (event.type === "subagent_lifecycle") {
					useSubagentSessionsStore.getState().applyLifecycle({
						...event,
						parentSessionId: event.parentSessionId || sessionId,
					});
					return;
				}
				conflator.push(sessionId, event);
			},
		);
		const offPermission = pi.onPermissionRequest((req) => {
			useTranscriptStore.getState().addPermission(req.sessionId, req);
		});
		const offPermissionResolved = pi.onPermissionResolved((result) => {
			useTranscriptStore.getState().resolvePermission(result.sessionId, result.requestId);
		});
		const offTrust = pi.onTrustRequest(onTrustRequest);
		return () => {
			offEvent();
			conflator.dispose();
			offPermission();
			offPermissionResolved();
			offTrust();
		};
	}, [onTrustRequest]);
}
