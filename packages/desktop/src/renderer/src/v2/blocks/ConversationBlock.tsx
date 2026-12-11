import type { DeliveredFile, ProcessSegment, UIMessage } from "@drone/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { MessageList } from "../../components/chat/MessageList";
import { useT } from "../../i18n";
import { isDailyCwd } from "../../lib/daily";
import { basenameOf as baseName } from "../../lib/format";
import { useBotsStore } from "../../stores/bots";
import { selectActiveSession, useSessionsStore } from "../../stores/sessions";
import { useSubagentSessionsStore } from "../../stores/subagent-sessions";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { resolveSessionBot } from "../bot-session";
import { resolveModelDisplay } from "../composer-menus";
import { ActiveSubagentsPill } from "../conversation/ActiveSubagentsPill";
import { BiosafetyFallbackBanner, detectBiosafetyFallback } from "../conversation/BiosafetyFallbackBanner";
import { DeliverablesSection } from "../conversation/DeliverablesSection";
import { ProcessBlock, RunDot } from "../conversation/ProcessBlock";
import { deriveRun } from "../conversation/process-model";
import { PreviewPaneHeader, SidePaneContent } from "../conversation/SidePane";
import { SubagentSessionView } from "../conversation/SubagentSessionView";
import { useConversationRun, useWaitingTitle } from "../conversation/use-conversation-run";
import { V2TurnFooter } from "../conversation/V2TurnFooter";
import { WithheldNote } from "../conversation/WithheldNote";
import { withheldKind } from "../conversation/withheld";
import { StatusChip } from "../primitives";
import { askTrashConfirm } from "../product-confirms";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import { ResearchComposer } from "./ResearchComposer";
import { SteeringBubble } from "./SteeringBubble";
import "../conversation/conversation.css";
import "../conversation/conversation-prose.css";
import "../conversation/convo-polish.css";

const AUTO_OPEN_TODO_MIN_WIDTH = 1260;

/** 右侧栏开合控制：点预览/上下文/展开时打开；新建 task 仅在足够宽的桌面窗口自动展开；切会话时自动清旧预览 */
function useSyncPanelState(sessionId: string | null) {
	const [open, setOpen] = useState<boolean | undefined>(() =>
		useUiStore.getState().resourcePreview ? true : undefined,
	);
	const preview = useUiStore((s) => s.resourcePreview);
	const clearPreview = useUiStore((s) => s.clearResourcePreview);
	const todoCount = useTranscriptStore((s) => selectTranscript(s, sessionId).todos.length);
	const prevSessionIdRef = useRef<string | null>(sessionId);
	const prevTodoCountRef = useRef<number>(todoCount);

	useEffect(() => {
		if (prevSessionIdRef.current !== sessionId) {
			prevSessionIdRef.current = sessionId;
			prevTodoCountRef.current = todoCount;
			useUiStore.getState().clearResourcePreview();
		}
	}, [sessionId, todoCount]);

	useEffect(() => {
		if (preview) setOpen(true);
	}, [preview]);

	useEffect(() => {
		const prev = prevTodoCountRef.current;
		prevTodoCountRef.current = todoCount;
		const wide = typeof window === "undefined" || window.innerWidth >= AUTO_OPEN_TODO_MIN_WIDTH;
		if (prev === 0 && todoCount > 0 && wide) setOpen(true);
	}, [todoCount]);

	const openPanel = useCallback(() => {
		setOpen(true);
	}, []);

	return { open, setOpen, preview, clearPreview, openPanel };
}

/** 被宿主拦下正文的回复换成说明卡；其余消息走默认呈现 */
function renderWithheld(message: UIMessage) {
	const kind = withheldKind(message);
	return kind ? <WithheldNote kind={kind} /> : undefined;
}

function renderDeliveries(files: DeliveredFile[], sid: string | null) {
	return <DeliverablesSection files={files} sessionId={sid} confirmTrash={askTrashConfirm} />;
}

function ConversationHeader({
	state,
	projectLabel,
	modelId,
	modelLabel,
}: {
	state: "running" | "waiting" | "done" | "stopped" | "error";
	projectLabel: string;
	modelId?: string;
	modelLabel?: string;
}) {
	const t = useT();
	const cwd = useSessionsStore((s) => s.cwd);
	const sessionBotId = useSessionsStore((s) => selectActiveSession(s)?.botId);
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
			<span className="v2-convo-meta" title={modelId}>
				{modelLabel ? `${projectLabel} · ${modelLabel}` : projectLabel}
			</span>
		</>
	);
}

function hasCurrentTurnOutput(
	messages: readonly UIMessage[],
	streaming: ReturnType<typeof selectTranscript>["streaming"],
): boolean {
	if (
		streaming &&
		(streaming.text.trim().length > 0 ||
			streaming.thinking.trim().length > 0 ||
			streaming.tools.length > 0 ||
			streaming.subagentRuns.length > 0 ||
			Boolean(streaming.progress))
	) {
		return true;
	}
	let startIdx = 0;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		if (messages[i]?.kind === "user") {
			startIdx = i + 1;
			break;
		}
	}
	for (let i = startIdx; i < messages.length; i += 1) {
		const msg = messages[i];
		if (!msg) continue;
		if (msg.kind === "subagent") return true;
		if (
			msg.kind === "assistant" &&
			(msg.text.trim().length > 0 ||
				msg.thinking.trim().length > 0 ||
				msg.tools.length > 0 ||
				Boolean(msg.progress) ||
				Boolean(msg.route) ||
				Boolean(msg.contextRecall))
		) {
			return true;
		}
	}
	return false;
}

function PreparingHint({ visible }: { visible: boolean }) {
	const t = useT();
	if (!visible) return null;
	return (
		<div
			className="mx-auto flex w-full max-w-[var(--v2-convo-max-w,1040px)] items-center px-4 pt-1 pb-2"
			role="status"
			aria-live="polite"
			data-testid="v2-preparing-hint"
		>
			<StatusChip tone="working">{t("message.v2.headline.preparing")}</StatusChip>
		</div>
	);
}

/**
 * V2 会话页：挂在统一 WorkbenchShell 下，中央对话区含助手单行头、2px 流光进度与步骤摘要、
 * 出版物排版、交付产物卡片/清单切换与底部状态行；右栏为无标题统一单栏（Task + 文件 + 上下文），
 * 打开产物预览时顶栏单行显示文件名与返回按钮。
 */
export function ConversationBlock() {
	const t = useT();
	const sessionId = useSessionsStore((s) => s.activeSessionId);
	const activeSessionName = useSessionsStore((s) => selectActiveSession(s)?.name);
	const activeSubagent = useSubagentSessionsStore((s) => s.activeView);
	const cwd = useSessionsStore((s) => s.cwd);
	const projectLabel = !cwd || isDailyCwd(cwd) ? t("message.v2.panel.dailyRoot") : baseName(cwd);

	if (activeSubagent && activeSubagent.parentSessionId === sessionId) {
		return (
			<SubagentSessionView
				key={activeSubagent.childSessionId}
				active={activeSubagent}
				parentTitle={activeSessionName || projectLabel}
			/>
		);
	}
	return <ParentConversationView sessionId={sessionId} projectLabel={projectLabel} />;
}

function ParentConversationView({
	sessionId,
	projectLabel,
}: {
	sessionId: string | null;
	projectLabel: string;
}) {
	const t = useT();
	const model = useSessionsStore((s) => s.currentModel);
	const models = useSessionsStore((s) => s.models);
	const { messages, pendingMessages, agentActive, streaming } = useTranscriptStore((s) =>
		selectTranscript(s, sessionId),
	);
	const { run, segment } = useConversationRun(sessionId);
	const waitingTitle = useWaitingTitle(sessionId);
	const panel = useSyncPanelState(sessionId);
	const showPreparingHint =
		agentActive && run?.state !== "running" && !hasCurrentTurnOutput(messages, streaming);
	const activeSubagentCount = [...(streaming?.subagentRuns ?? []), ...(run?.subagentRuns ?? [])].filter(
		(item) => item.status === "running",
	).length;
	const turnActive = agentActive || streaming !== null || activeSubagentCount > 0;
	const state = turnActive ? (waitingTitle ? "waiting" : "running") : (run?.state ?? "done");
	const modelLabel = model ? resolveModelDisplay(model, models, t).label : undefined;

	const renderProcess = (row: ProcessSegment) => {
		const derived = deriveRun(row, row.key === segment?.key ? waitingTitle : undefined);
		return (
			<>
				<ProcessBlock run={derived} onInspect={panel.openPanel} turnActive={row.turnActive} />
				{derived.artifacts.length > 0 && renderDeliveries(derived.artifacts, sessionId)}
			</>
		);
	};

	const renderTurnFooter = (info: Omit<Parameters<typeof V2TurnFooter>[0], "onOpenContext">) => {
		const biosafetyMatch = !info.running ? detectBiosafetyFallback(messages, info.replyText) : null;
		return (
			<>
				{biosafetyMatch && <BiosafetyFallbackBanner match={biosafetyMatch} />}
				<V2TurnFooter {...info} onOpenContext={panel.openPanel} />
			</>
		);
	};

	const sideHeader = panel.preview ? (
		<PreviewPaneHeader target={panel.preview} onBack={panel.clearPreview} />
	) : (
		<span className="v2-sync-aside-label">{t("message.v2.panel.title")}</span>
	);

	return (
		<WorkbenchShell
			testId="v2-conversation"
			className="v2-convo"
			header={
				<ConversationHeader
					state={state}
					projectLabel={projectLabel}
					modelId={model?.modelId}
					modelLabel={modelLabel}
				/>
			}
			sideOpen={panel.open}
			onSideOpenChange={panel.setOpen}
			sideHeader={sideHeader}
			side={<SidePaneContent run={run} />}
		>
			<div className="v2-convo-main">
				<div className="v2-convo-list">
					<MessageList
						renderProcess={renderProcess}
						renderMessage={renderWithheld}
						renderDeliveries={renderDeliveries}
						renderTurnFooter={renderTurnFooter}
						confirmTrash={askTrashConfirm}
						showCopyAction={false}
						showForkAction={false}
					/>
				</div>
				<PreparingHint visible={showPreparingHint} />
				<div className="v2-convo-foot">
					<SteeringBubble items={pendingMessages} />
					<ActiveSubagentsPill runs={streaming?.subagentRuns ?? []} />
					<ResearchComposer submitLabel={t("composer.send")} />
				</div>
			</div>
		</WorkbenchShell>
	);
}
