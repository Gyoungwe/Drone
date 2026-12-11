import {
	buildChatRows,
	type DeliveredFile,
	deriveRunInspectors,
	deriveTurnTimings,
	deriveTurnUsage,
	groupProcessRows,
	type ProcessSegment,
	type TurnTiming,
	type UsageDisplayTotal,
} from "@drone/shared";
import { useCallback, useMemo, useRef } from "react";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { selectTranscript, type UIMessage, useTranscriptStore } from "../../stores/transcript";
import { V2Button } from "../../v2/primitives";
import type { ConfirmTrash } from "../ui/file-menu";
import { ModelWaitNote } from "./ModelWaitNote";
import {
	buildTurnTimingByMessageId,
	collectFirstAssistantRowKeys,
	renderChatRow,
} from "./message-row-renderer";
import { chatScrollerClassName, shouldDeferRowRendering } from "./message-window";
import { RetryNote } from "./RetryNote";
import { SelectionToolbar } from "./SelectionToolbar";
import { SessionMinimap } from "./SessionMinimap";
import { deriveTurnDisplayMeta } from "./turn-meta";
import { useMessageFollow } from "./use-message-follow";
import { useMessageWindow } from "./use-message-window";

/**
 * 中央消息流：最大宽度随 --v2-convo-max-w（760px–1040px 流体容器自适应）居中。
 * 合并规则：公开阶段说明、正文和模型响应轮次分别界定工具组——
 * 正文出现时组关闭、正文作为独立块渲染（与 working 定义一致：用户消息 → 下一次正文之间）。
 *
 * 底部跟随：ResizeObserver 监听内容/容器尺寸（流式追加、图片加载、窗口缩放），
 * 跟随中即时贴底（RO 回调早于 paint，无闪烁）；仅「向上滚动」脱离跟随，回到底部恢复；
 * 用户发出新消息与切换会话时强制回底。脱离跟随时显示浮动回底按钮。
 */
export function MessageList({
	sessionId,
	renderProcess,
	renderMessage,
	renderDeliveries,
	renderTurnFooter,
	showCopyAction = true,
	showForkAction = true,
	showRecallAction,
	showSelectionToolbar,
}: {
	/** 显式指定要渲染的会话 id（缺省读全局 activeSessionId；附属子会话主视图传入 childSessionId） */
	sessionId?: string | null;
	/** 过程段的外观由外壳决定（V2 传自己的过程块） */
	renderProcess: (segment: ProcessSegment) => React.ReactNode;
	/** 外壳接管个别消息（V2：被宿主拦下的回复换成说明卡）；返回 undefined 用默认呈现 */
	renderMessage?: (message: UIMessage) => React.ReactNode | undefined;
	/** 外壳接管本轮交付产物区（V2：卡片/清单切换 + 预览/打开/全部打开） */
	renderDeliveries: (files: DeliveredFile[], sessionId: string | null) => React.ReactNode;
	/** 外壳接管轮末底部状态行（V2：复制正文 + 从此处分叉 + 上下文按钮 + 耗时/缓存/费用） */
	renderTurnFooter: (info: {
		turnIndex: number;
		timing?: TurnTiming;
		usage?: UsageDisplayTotal;
		running: boolean;
		replyText?: string;
		forkEntryId?: string;
		forkMatchText?: string;
	}) => React.ReactNode;
	/** 兼容调用方透传的删除确认回调（实际交付区由 renderDeliveries 渲染） */
	confirmTrash?: ConfirmTrash;
	/** 是否在消息操作行渲染复制按钮（V2 轮末自带复制正文时传 false） */
	showCopyAction?: boolean;
	/** 是否在消息操作行渲染分叉按钮（V2 轮末自带分叉时传 false） */
	showForkAction?: boolean;
	/** 是否允许用户消息撤回动作（附属子会话主视图默认关闭，防止误撤回父会话） */
	showRecallAction?: boolean;
	/** 是否启用选中文本浮出工具条（附属子会话主视图默认关闭，防止误写父会话草稿/分叉父会话） */
	showSelectionToolbar?: boolean;
}) {
	const t = useT();
	const storeActiveSessionId = useSessionsStore((s) => s.activeSessionId);
	const activeSessionId = sessionId !== undefined ? sessionId : storeActiveSessionId;
	const isForeignSession = sessionId !== undefined && sessionId !== storeActiveSessionId;
	const allowRecall = showRecallAction ?? !isForeignSession;
	const allowSelectionToolbar = showSelectionToolbar ?? !isForeignSession;
	const transcript = useTranscriptStore((s) => selectTranscript(s, activeSessionId));

	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const lastUserMessageId = transcript.messages.findLast((message) => message.kind === "user")?.id;
	const {
		following,
		followingRef,
		updateFollowing,
		pinToBottom,
		syncScrollRefs,
		handleScroll,
		handleSummaryToggle,
	} = useMessageFollow({
		activeSessionId,
		lastUserMessageId,
		agentActive: transcript.agentActive,
		runEndedAt: transcript.runEndedAt,
		scrollRef,
		contentRef,
	});

	// 轮次数据：文件变更 + 计时。进场动画只给「本会话查看期间新出现的最后一轮」播：基线在切会话/
	// 历史重建时对齐，不随渲染更新（防 turn_end 紧随的二次渲染摘掉动画类）；行定位/上提规则全部在
	// shared buildChatRows 内完成（opts 传入，与 shared 分组逻辑一致）
	const turnUsages = useMemo(() => deriveTurnUsage(transcript.messages), [transcript.messages]);
	const turnInspectors = useMemo(() => deriveRunInspectors(transcript.messages), [transcript.messages]);
	const turnTimings = useMemo(
		() => deriveTurnTimings(transcript.messages, transcript.runEndedAt),
		[transcript.messages, transcript.runEndedAt],
	);
	const turnTimingByMessageId = useMemo(
		() => buildTurnTimingByMessageId(transcript.messages, turnTimings),
		[transcript.messages, turnTimings],
	);
	const turnMetaByIndex = useMemo(() => deriveTurnDisplayMeta(transcript.messages), [transcript.messages]);
	const turnBaselineRef = useRef({ sid: activeSessionId, count: 0 });
	if (turnBaselineRef.current.sid !== activeSessionId) {
		turnBaselineRef.current = { sid: activeSessionId, count: turnTimings.length };
	}
	const enteringTurn =
		turnTimings.length > turnBaselineRef.current.count ? (turnTimings.at(-1)?.turnIndex ?? null) : null;

	// 行序列由 shared buildChatRows 产出（与 shared 分组逻辑一致）；此处只做行模型 → JSX 映射。
	// useMemo：滚动/跟随等本组件局部 state 翻转不重跑（历史长会话单次 ~60µs+）；transcript 每
	// 次变更（合流后 ≤ 1 次/帧）重跑一次是预期成本；turnChanges/turnTimings/enteringTurn 是轮末行输入
	const rows = useMemo(
		() =>
			buildChatRows(transcript, String(activeSessionId), Date.now(), {
				turnTimings,
				enteringTurn,
			}),
		[transcript, activeSessionId, turnTimings, enteringTurn],
	);

	const firstAssistantRowKeys = useMemo(
		() => collectFirstAssistantRowKeys(rows, renderMessage),
		[rows, renderMessage],
	);

	const rowRenderCtx = {
		activeSessionId,
		showCopyAction,
		showForkAction,
		showRecallAction: allowRecall,
		disableErrorRecovery: isForeignSession,
		turnUsages,
		turnInspectors,
		turnTimings,
		turnTimingByMessageId,
		turnMetaByIndex,
		firstAssistantRowKeys,
		renderMessage,
		renderDeliveries,
		renderTurnFooter,
	};
	const streaming = transcript.streaming;
	const hasRunningSubagent = streaming?.subagentRuns.some((run) => run.status === "running") ?? false;
	const activeTurn = transcript.agentActive || streaming !== null || hasRunningSubagent;
	const grouped = useMemo(() => groupProcessRows(rows, activeTurn), [rows, activeTurn]);
	const releaseFollow = useCallback(() => updateFollowing(false), [updateFollowing]);
	const {
		visibleRows,
		hiddenCount,
		turns,
		turnIndexByRowKey,
		activeTurnIndex,
		loadOlder,
		handleWindowScroll,
		jumpToTurn,
	} = useMessageWindow({
		sessionId: activeSessionId,
		grouped,
		scrollRef,
		isFollowingRef: followingRef,
		onReleaseFollow: releaseFollow,
		onSyncScrollRefs: syncScrollRefs,
	});

	const items: React.ReactNode[] = visibleRows.map((row, idx) => {
		const content = row.kind === "process" ? renderProcess(row) : renderChatRow(row, rowRenderCtx);
		const turnIndex = turnIndexByRowKey.get(row.key);
		const defer = shouldDeferRowRendering(idx, visibleRows.length);
		return (
			<div
				key={row.key}
				data-chat-row-key={row.key}
				data-chat-turn-index={turnIndex}
				className={defer ? "chat-row-deferred" : undefined}
			>
				{content}
			</div>
		);
	});

	const handleScrollWithWindow = () => {
		handleScroll();
		handleWindowScroll();
	};

	return (
		<div className="chat-stream-shell relative h-full">
			{/* overflow-x-hidden：任何行内容异常超宽都只裁剪，不产生页面级横向滚动条 */}
			{/* scrollbar-gutter:stable：永久保留滚动条槽位——展开折叠组跨过溢出阈值时滚动条出现/消失
			    会挤掉布局宽度，导致居中列（mx-auto max-w-760）整体左右横移；悬浮滚动条模式下无副作用 */}
			<div
				ref={scrollRef}
				onScroll={handleScrollWithWindow}
				onClickCapture={handleSummaryToggle}
				data-following={following ? "true" : "false"}
				className={chatScrollerClassName(following)}
			>
				<div
					ref={contentRef}
					className="mx-auto flex max-w-[var(--v2-convo-max-w,1040px)] flex-col gap-4 px-4 pt-5 pb-10"
				>
					{hiddenCount > 0 && (
						<div className="flex justify-center pb-1">
							<V2Button variant="ghost" size="xs" data-testid="load-older-messages" onClick={loadOlder}>
								{t("message.loadOlder", { count: hiddenCount })}
							</V2Button>
						</div>
					)}
					{items}
					{transcript.retrying && <RetryNote info={transcript.retrying} />}
					{transcript.modelWait && activeSessionId && (
						<ModelWaitNote key={activeSessionId} info={transcript.modelWait} sessionId={activeSessionId} />
					)}
				</div>
			</div>
			<SessionMinimap turns={turns} activeTurnIndex={activeTurnIndex} onSelectTurn={jumpToTurn} />
			{/* 选中文字浮出菜单：定位在滚动容器内以便判断选区归属（fixed 定位不受父级影响） */}
			{allowSelectionToolbar && <SelectionToolbar containerRef={scrollRef} />}
			{!following && (
				<V2Button
					type="button"
					variant="secondary"
					size="sm"
					className="chat-scroll-bottom"
					onClick={() => {
						updateFollowing(true);
						pinToBottom(window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");
					}}
					aria-label={t("message.scrollToBottom")}
				>
					<svg
						width="13"
						height="13"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="2"
						strokeLinecap="round"
						strokeLinejoin="round"
						aria-hidden="true"
					>
						<path d="M12 5v14" />
						<path d="m19 12-7 7-7-7" />
					</svg>
					{t("message.scrollToBottom")}
				</V2Button>
			)}
		</div>
	);
}
