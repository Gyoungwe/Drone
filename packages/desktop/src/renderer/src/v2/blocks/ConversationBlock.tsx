import type { ProcessSegment, UIMessage } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { MessageList } from "../../components/chat/MessageList";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useUiStore } from "../../stores/ui";
import { ProcessBlock, RunDot } from "../conversation/ProcessBlock";
import { deriveRun } from "../conversation/process-model";
import { SessionMeadow } from "../conversation/SessionMeadow";
import { PaneToggle, SidePane } from "../conversation/SidePane";
import { meadowLabels } from "../conversation/step-text";
import { useConversationRun, useWaitingTitle } from "../conversation/use-conversation-run";
import { WithheldNote } from "../conversation/WithheldNote";
import { withheldKind } from "../conversation/withheld";
import { askTrashConfirm } from "../product-confirms";
import { ResearchComposer } from "./ResearchComposer";
import "../conversation/conversation.css";

/** 右侧栏的开合、跟随与聚焦：点「在边栏展开」= 打开并聚焦该步、暂停跟随；点对话里的链接 = 打开并预览 */
function useSyncPanelState() {
	const [open, setOpen] = useState(true);
	const preview = useUiStore((s) => s.resourcePreview);
	useEffect(() => {
		if (preview) setOpen(true);
	}, [preview]);
	const [autoSync, setAutoSync] = useState(true);
	const [focused, setFocused] = useState<string | null>(null);
	const inspect = useCallback((stepId: string) => {
		setFocused(stepId);
		setAutoSync(false);
		setOpen(true);
	}, []);
	// 边栏里点步骤：展开着就收起（同时停止跟随，免得进行中的一步又自己弹开），没展开就展开
	const toggle = useCallback((stepId: string, wasOpen: boolean) => {
		setAutoSync(false);
		setFocused(wasOpen ? null : stepId);
	}, []);
	return { open, setOpen, autoSync, setAutoSync, focused, inspect, toggle };
}

/**
 * V2 会话页（负责人 ProcessBlockWithSyncPanel 原型）：左侧对话（消息流里的过程块换成 V2 过程块）
 * + 底部研究输入框与会话草坪（随本轮状态生长），右侧栏（边栏 / 预览同级）。本轮模型见 useConversationRun。
 */
/** 被宿主拦下正文的回复换成说明卡；其余消息走默认呈现 */
function renderWithheld(message: UIMessage) {
	const kind = withheldKind(message);
	return kind ? <WithheldNote kind={kind} /> : undefined;
}

export function ConversationBlock() {
	const t = useT();
	const sessionId = useSessionsStore((s) => s.activeSessionId);
	const { run, segment } = useConversationRun(sessionId);
	const waitingTitle = useWaitingTitle(sessionId);
	const panel = useSyncPanelState();
	const state = run?.state ?? "done";
	// 每个过程块各自推模型；只有最后一段（本轮）在运行时带上待确认标题
	const renderProcess = (row: ProcessSegment) => (
		<ProcessBlock
			run={deriveRun(row, row.key === segment?.key ? waitingTitle : undefined)}
			onInspect={panel.inspect}
		/>
	);
	return (
		<section className="v2-convo" data-testid="v2-conversation">
			<div className="v2-convo-main">
				<header className="v2-convo-head">
					<span className="v2-convo-state">
						<RunDot state={state} />
						{t(`message.v2.state.${state}`)}
					</span>
					{!panel.open && <PaneToggle open={false} onClick={() => panel.setOpen(true)} />}
				</header>
				<div className="v2-convo-list">
					<MessageList
						renderProcess={renderProcess}
						renderMessage={renderWithheld}
						confirmTrash={askTrashConfirm}
					/>
				</div>
				<div className="v2-convo-foot">
					<ResearchComposer submitLabel={t("composer.send")} />
					<SessionMeadow progress={run?.progress ?? 1} state={state} labels={meadowLabels(run, t)} />
				</div>
			</div>
			{panel.open && (
				<SidePane
					run={run}
					focusedStepId={panel.focused}
					autoSync={panel.autoSync}
					onToggleAutoSync={panel.setAutoSync}
					onFocusStep={panel.inspect}
					onToggleStep={panel.toggle}
					onClose={() => panel.setOpen(false)}
				/>
			)}
		</section>
	);
}
