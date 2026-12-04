import type { DeliveredFile, ProcessSegment, UIMessage } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { MessageList } from "../../components/chat/MessageList";
import { useT } from "../../i18n";
import { isDailyCwd } from "../../lib/daily";
import { useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { useUiStore } from "../../stores/ui";
import { resolveSessionBot } from "../bot-session";
import { DeliverablesSection } from "../conversation/DeliverablesSection";
import { ProcessBlock, RunDot } from "../conversation/ProcessBlock";
import { deriveRun } from "../conversation/process-model";
import { SessionMeadow } from "../conversation/SessionMeadow";
import { type RightPanelTab, SidePaneContent, SidePaneTabs } from "../conversation/SidePane";
import { meadowLabels } from "../conversation/step-text";
import { useConversationRun, useWaitingTitle } from "../conversation/use-conversation-run";
import { V2TurnFooter } from "../conversation/V2TurnFooter";
import { WithheldNote } from "../conversation/WithheldNote";
import { withheldKind } from "../conversation/withheld";
import { askTrashConfirm } from "../product-confirms";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import { ResearchComposer } from "./ResearchComposer";
import "../conversation/conversation.css";
import "../conversation/conversation-prose.css";

const baseName = (path: string) => path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;

/** 右侧栏的开合、页签、跟随与聚焦：点「在边栏展开」= 打开执行轨迹；点「上下文」= 打开文件与上下文；点链接 = 打开预览 */
function useSyncPanelState() {
	const [open, setOpen] = useState<boolean | undefined>(undefined);
	const [tab, setTab] = useState<RightPanelTab>("trace");
	const preview = useUiStore((s) => s.resourcePreview);
	useEffect(() => {
		if (preview) {
			setTab("preview");
			setOpen(true);
		} else {
			setTab((prev) => (prev === "preview" ? "trace" : prev));
		}
	}, [preview]);
	const [autoSync, setAutoSync] = useState(true);
	const [focused, setFocused] = useState<string | null>(null);
	const inspect = useCallback((stepId: string) => {
		setFocused(stepId);
		setAutoSync(false);
		setTab("trace");
		setOpen(true);
	}, []);
	const openTab = useCallback((next: RightPanelTab) => {
		setTab(next);
		setOpen(true);
	}, []);
	const toggle = useCallback((stepId: string, wasOpen: boolean) => {
		setAutoSync(false);
		setFocused(wasOpen ? null : stepId);
	}, []);
	return { open, setOpen, tab, setTab, openTab, autoSync, setAutoSync, focused, inspect, toggle };
}

/** 被宿主拦下正文的回复换成说明卡；其余消息走默认呈现 */
function renderWithheld(message: UIMessage) {
	const kind = withheldKind(message);
	return kind ? <WithheldNote kind={kind} /> : undefined;
}

function ConversationHeader({
	state,
	projectLabel,
	modelId,
}: {
	state: "running" | "waiting" | "done" | "stopped" | "error";
	projectLabel: string;
	modelId?: string;
}) {
	const t = useT();
	const cwd = useSessionsStore((s) => s.cwd);
	const sessionBotId = useSessionsStore(
		(s) => s.sessions.find((x) => x.sessionId === s.activeSessionId)?.botId,
	);
	const botRows = useBotsStore((s) => s.rows);
	const botsLoaded = useBotsStore((s) => s.loaded);
	useEffect(() => {
		if (!botsLoaded) void useBotsStore.getState().load(cwd);
	}, [botsLoaded, cwd]);
	const sessionBot = resolveSessionBot(sessionBotId, botRows);
	return (
		<>
			<span className="v2-convo-state">
				<RunDot state={state} />
				{t(`message.v2.state.${state}`)}
			</span>
			{sessionBot && (
				<span className="v2-convo-bot" data-testid="v2-convo-bot" data-bot-id={sessionBot.id}>
					<BotAvatar kind={resolveBotAvatar(sessionBot.avatar, sessionBot.name)} size={24} />
					<span>{sessionBot.name}</span>
				</span>
			)}
			<span className="v2-convo-meta">{modelId ? `${projectLabel} · ${modelId}` : projectLabel}</span>
		</>
	);
}

/**
 * V2 会话页：挂在统一 WorkbenchShell 下，中央对话区含助手单行头、2px 流光进度与步骤摘要、
 * 出版物排版、交付产物卡片/清单切换与底部状态行；右栏双页签「执行轨迹」/「文件与上下文」。
 */
export function ConversationBlock() {
	const t = useT();
	const sessionId = useSessionsStore((s) => s.activeSessionId);
	const cwd = useSessionsStore((s) => s.cwd);
	const model = useSessionsStore((s) => s.currentModel);
	const { run, segment } = useConversationRun(sessionId);
	const waitingTitle = useWaitingTitle(sessionId);
	const panel = useSyncPanelState();
	const state = run?.state ?? "done";
	const projectLabel = !cwd || isDailyCwd(cwd) ? t("message.v2.panel.dailyRoot") : baseName(cwd);

	const renderProcess = (row: ProcessSegment) => {
		const derived = deriveRun(row, row.key === segment?.key ? waitingTitle : undefined);
		return (
			<>
				<ProcessBlock run={derived} onInspect={panel.inspect} />
				{derived.artifacts.length > 0 && (
					<DeliverablesSection
						files={derived.artifacts}
						sessionId={sessionId}
						confirmTrash={askTrashConfirm}
					/>
				)}
			</>
		);
	};

	const renderDeliveries = (files: DeliveredFile[], sid: string | null) => (
		<DeliverablesSection files={files} sessionId={sid} confirmTrash={askTrashConfirm} />
	);

	return (
		<WorkbenchShell
			testId="v2-conversation"
			className="v2-convo"
			header={<ConversationHeader state={state} projectLabel={projectLabel} modelId={model?.modelId} />}
			sideOpen={panel.open}
			onSideOpenChange={panel.setOpen}
			sideHeader={<SidePaneTabs tab={panel.tab} onTab={panel.setTab} />}
			side={
				<SidePaneContent
					tab={panel.tab}
					run={run}
					focusedStepId={panel.focused}
					autoSync={panel.autoSync}
					onToggleAutoSync={panel.setAutoSync}
					onFocusStep={panel.inspect}
					onToggleStep={panel.toggle}
				/>
			}
		>
			<div className="v2-convo-main">
				<div className="v2-convo-list">
					<MessageList
						renderProcess={renderProcess}
						renderMessage={renderWithheld}
						renderDeliveries={renderDeliveries}
						renderTurnFooter={(info) => (
							<V2TurnFooter
								timing={info.timing}
								usage={info.usage}
								running={info.running}
								replyText={info.replyText}
								onOpenContext={() => panel.openTab("context")}
							/>
						)}
						confirmTrash={askTrashConfirm}
					/>
				</div>
				<div className="v2-convo-foot">
					<ResearchComposer submitLabel={t("composer.send")} />
					<SessionMeadow progress={run?.progress ?? 1} state={state} labels={meadowLabels(run, t)} />
				</div>
			</div>
		</WorkbenchShell>
	);
}
