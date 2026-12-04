import {
	buildChatRows,
	type ChatRow,
	DELIVER_TOOL,
	type DeliveredFile,
	deriveRunInspectors,
	deriveTurnChanges,
	deriveTurnTimings,
	deriveTurnUsage,
	groupProcessRows,
	isAwaitingFirstOutput,
	type ProcessSegment,
	parseDeliveryArgs,
	type TurnTiming,
	type UsageDisplayTotal,
} from "@drone/shared";
import { type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { selectTranscript, type UIMessage, useTranscriptStore } from "../../stores/transcript";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import type { ConfirmTrash } from "../ui/file-menu";
import { CenterOrb } from "./CenterOrb";
import { DeliveryCards } from "./DeliveryCards";
import { MessageItem } from "./MessageItem";
import { MetaGroup } from "./MetaGroup";
import { ModelWaitNote } from "./ModelWaitNote";
import { ProcessBlock } from "./ProcessBlock";
import { RetryNote } from "./RetryNote";
import { SelectionToolbar } from "./SelectionToolbar";
import { SubagentRunCard } from "./SubagentRunCard";
import { TurnFooter } from "./TurnFooter";
import { deriveTurnDisplayMeta } from "./turn-meta";
import { useShownWorking } from "./use-shown-working";

/** 距底 ≤ 此值视为「在底部」，自动恢复跟随 */
const BOTTOM_THRESHOLD = 48;

/**
 * 中央消息流：最大宽度 760px 居中。
 * 合并规则：公开阶段说明、正文和模型响应轮次分别界定工具组——
 * 正文出现时组关闭、正文作为独立块渲染（与 working 定义一致：用户消息 → 下一次正文之间）。
 *
 * 底部跟随：ResizeObserver 监听内容/容器尺寸（流式追加、图片加载、窗口缩放），
 * 跟随中即时贴底（RO 回调早于 paint，无闪烁）；仅「向上滚动」脱离跟随，回到底部恢复；
 * 用户发出新消息与切换会话时强制回底。脱离跟随时显示浮动回底按钮。
 */
export function MessageList({
	renderProcess,
	renderMessage,
	renderDeliveries,
	renderTurnFooter,
	confirmTrash,
}: {
	/** 过程段的外观由外壳决定（V2 传自己的过程块）；不传用旧界面的 ProcessBlock（逐行渲染子行） */
	renderProcess?: (segment: ProcessSegment) => React.ReactNode;
	/** 外壳接管个别消息（V2：被宿主拦下的回复换成说明卡）；返回 undefined 用默认呈现 */
	renderMessage?: (message: UIMessage) => React.ReactNode | undefined;
	/** 外壳接管本轮交付产物区（V2：卡片/清单切换 + 预览/打开/全部打开） */
	renderDeliveries?: (files: DeliveredFile[], sessionId: string | null) => React.ReactNode;
	/** 外壳接管轮末底部状态行（V2：上下文按钮 + 复制正文 + 耗时/缓存/费用） */
	renderTurnFooter?: (info: {
		turnIndex: number;
		timing?: TurnTiming;
		usage?: UsageDisplayTotal;
		running: boolean;
		replyText?: string;
	}) => React.ReactNode;
	/** 交付卡右键「删除」的确认（V2 传产品弹窗）；不传用系统框（旧界面） */
	confirmTrash?: ConfirmTrash;
} = {}) {
	const t = useT();
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const transcript = useTranscriptStore((s) => selectTranscript(s, activeSessionId));

	// 中央状态动画（设置开关，与状态行小 orb 解耦）：只在「本轮还没有任何可见输出」时显示——
	// 工具卡 / 思考 / 正文一出现立即让位（endImmediately），长任务期间不再盖住文字；
	// 运行中状态由 MetaGroup 状态行小 orb 持续表示。resetKey=会话 id：切会话立即对齐，不滞留旧动画
	const centerOrbEnabled = useUiPreferencesStore((s) => s.centerOrbEnabled);
	const awaitingFirstOutput = isAwaitingFirstOutput(transcript);
	const shownWorking = useShownWorking(awaitingFirstOutput, !awaitingFirstOutput, activeSessionId);

	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	/** 跟随状态的 ref 镜像：ResizeObserver / scroll 回调里读最新值 */
	const followingRef = useRef(true);
	const [following, setFollowing] = useState(true);
	const lastScrollTopRef = useRef(0);
	const lastScrollHeightRef = useRef(0);

	const updateFollowing = useCallback((value: boolean) => {
		followingRef.current = value;
		setFollowing(value);
	}, []);

	const pinToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
		const el = scrollRef.current;
		if (el) {
			el.scrollTo({ top: el.scrollHeight, behavior });
			// Layout clamping/programmatic scrolling is not an upward user gesture.
			lastScrollTopRef.current = el.scrollTop;
			lastScrollHeightRef.current = el.scrollHeight;
		}
	}, []);

	// 尺寸变化（流式追加、图片加载、窗口缩放）→ 跟随中保持贴底
	useEffect(() => {
		const scroll = scrollRef.current;
		const content = contentRef.current;
		if (!scroll || !content) return;
		const observer = new ResizeObserver(() => {
			if (followingRef.current) pinToBottom();
		});
		observer.observe(content);
		observer.observe(scroll);
		return () => observer.disconnect();
	}, [pinToBottom]);

	// Find the latest user even when React batches it with the first assistant update.
	const lastUserMessageId = transcript.messages.findLast((message) => message.kind === "user")?.id;
	useEffect(() => {
		if (!lastUserMessageId) return;
		updateFollowing(true);
		pinToBottom();
	}, [lastUserMessageId, pinToBottom, updateFollowing]);

	// 切换会话 → 回到底部并恢复跟随
	// biome-ignore lint/correctness/useExhaustiveDependencies: activeSessionId 是刻意的重跑触发器（切换会话时重新贴底）
	useEffect(() => {
		updateFollowing(true);
		pinToBottom();
	}, [activeSessionId, pinToBottom, updateFollowing]);

	// Settle after the final answer replaces streaming content. ResizeObserver keeps
	// following later Markdown/image layout; an intentional scroll-up stays untouched.
	useEffect(() => {
		if (transcript.agentActive || !transcript.runEndedAt) return;
		const frame = requestAnimationFrame(() => {
			if (followingRef.current) pinToBottom();
		});
		return () => cancelAnimationFrame(frame);
	}, [transcript.agentActive, transcript.runEndedAt, pinToBottom]);

	// 仅「向上滚动」脱离跟随（程序性向下贴底/平滑回底不中断跟随）；到达底部恢复。
	// 压缩/消息重建会让内容变矮、浏览器把 scrollTop 往下钳——高度收缩导致的 top 下降
	// 不是用户意图，不释放跟随（否则每次 compaction 后跟随静默死亡）；RO 会随即重新贴底。
	const handleScroll = () => {
		const el = scrollRef.current;
		if (!el) return;
		const heightShrank = el.scrollHeight < lastScrollHeightRef.current;
		const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD;
		if (atBottom) updateFollowing(true);
		else if (el.scrollTop < lastScrollTopRef.current && !heightShrank) updateFollowing(false);
		lastScrollTopRef.current = el.scrollTop;
		lastScrollHeightRef.current = el.scrollHeight;
	};

	// 展开/折叠任何折叠组（details summary）→ 释放底部跟随：否则贴底 RO 会在高度动画期间
	// 持续拉回底部，出现「Worked 上移 + 内容下展」两边同动的不稳定感。释放后视口钉在点击处、
	// 新内容向下展开，与「向上滚动脱离」同一语义（滚回底部即恢复跟随）
	const handleSummaryToggle = (e: MouseEvent) => {
		if (e.target instanceof Element && e.target.closest("summary")) updateFollowing(false);
	};

	// 轮次数据：文件变更 + 计时。进场动画只给「本会话查看期间新出现的最后一轮」播：基线在切会话/
	// 历史重建时对齐，不随渲染更新（防 turn_end 紧随的二次渲染摘掉动画类）；行定位/上提规则全部在
	// shared buildChatRows 内完成（opts 传入，与 shared 分组逻辑一致）
	const turnUsages = useMemo(() => deriveTurnUsage(transcript.messages), [transcript.messages]);
	const turnInspectors = useMemo(() => deriveRunInspectors(transcript.messages), [transcript.messages]);
	const turnChanges = useMemo(() => deriveTurnChanges(transcript.messages), [transcript.messages]);
	const turnTimings = useMemo(
		() => deriveTurnTimings(transcript.messages, transcript.runEndedAt),
		[transcript.messages, transcript.runEndedAt],
	);
	const turnTimingByMessageId = useMemo(() => {
		const map = new Map<string, (typeof turnTimings)[number]>();
		let turnIndex = -1;
		for (const message of transcript.messages) {
			if (message.kind === "user") {
				turnIndex += 1;
				continue;
			}
			if (message.kind === "assistant") {
				const timing = turnTimings[turnIndex];
				if (timing) map.set(message.id, timing);
			}
		}
		return map;
	}, [transcript.messages, turnTimings]);
	const turnMetaByIndex = useMemo(() => deriveTurnDisplayMeta(transcript.messages), [transcript.messages]);
	const turnBaselineRef = useRef({ sid: activeSessionId, count: 0 });
	if (turnBaselineRef.current.sid !== activeSessionId) {
		turnBaselineRef.current = { sid: activeSessionId, count: turnTimings.length };
	}
	const enteringTurn =
		turnTimings.length > turnBaselineRef.current.count
			? (turnTimings[turnTimings.length - 1]?.turnIndex ?? null)
			: null;

	// 行序列由 shared buildChatRows 产出（与 shared 分组逻辑一致）；此处只做行模型 → JSX 映射。
	// useMemo：滚动/跟随等本组件局部 state 翻转不重跑（历史长会话单次 ~60µs+）；transcript 每
	// 次变更（合流后 ≤ 1 次/帧）重跑一次是预期成本；turnChanges/turnTimings/enteringTurn 是轮末行输入
	const rows = useMemo(
		() =>
			buildChatRows(transcript, String(activeSessionId), Date.now(), {
				turnChanges,
				turnTimings,
				enteringTurn,
			}),
		[transcript, activeSessionId, turnChanges, turnTimings, enteringTurn],
	);

	// 行 → JSX：过程行（阶段说明 / 折叠工具组）先由 shared groupProcessRows 折成过程块，
	// 消息流只留结论；块内子行仍按原规则渲染（MetaGroup 的实时行为不变）。
	const renderRow = (row: ChatRow): React.ReactNode => {
		if (row.kind === "turnDiff") {
			// 已完成轮次保留上提 16px，和普通消息的 8px 净距对齐；运行轮 / 紧邻折叠组的轮不上提
			const turnIndex = row.timing?.turnIndex ?? row.changes?.turnIndex ?? -1;
			if (renderTurnFooter) {
				return (
					<div key={row.key}>
						{renderTurnFooter({
							turnIndex,
							timing: row.timing,
							usage: turnIndex >= 0 ? turnUsages[turnIndex] : undefined,
							running: row.running,
							replyText: turnIndex >= 0 ? turnMetaByIndex.replies.get(turnIndex) : undefined,
						})}
					</div>
				);
			}
			return (
				<div key={row.key} className={row.running || row.afterMetaGroup ? undefined : "-mt-4"}>
					<TurnFooter
						turnIndex={turnIndex}
						changes={row.changes}
						timing={row.timing}
						usage={turnIndex >= 0 ? turnUsages[turnIndex] : undefined}
						run={turnIndex >= 0 ? turnInspectors[turnIndex] : undefined}
						running={row.running}
						entering={row.entering}
					/>
				</div>
			);
		}
		if (row.kind === "metaGroup") {
			const delivered = row.items.flatMap((item) =>
				item.tools
					.filter((tool) => tool.name === DELIVER_TOOL && tool.state === "done")
					.flatMap((tool) => parseDeliveryArgs(tool.args)),
			);
			if (delivered.length)
				return (
					<div key={row.key}>
						<MetaGroup
							items={row.items}
							working={row.working}
							endImmediately={row.endImmediately}
							subagentCount={row.subagentCount}
							statusText={row.statusText}
						/>
						{renderDeliveries ? (
							renderDeliveries(delivered, activeSessionId ? String(activeSessionId) : null)
						) : (
							<DeliveryCards
								files={delivered}
								sessionId={activeSessionId ? String(activeSessionId) : null}
								confirmTrash={confirmTrash}
							/>
						)}
					</div>
				);
			return (
				<MetaGroup
					key={row.key}
					items={row.items}
					working={row.working}
					endImmediately={row.endImmediately}
					subagentCount={row.subagentCount}
					statusText={row.statusText}
				/>
			);
		}
		if (row.kind === "streamingSubagents") {
			return <SubagentRunCard key={row.key} runs={row.runs} />;
		}
		const custom = renderMessage?.(row.message);
		if (custom !== undefined) return <div key={row.key}>{custom}</div>;
		return (
			<MessageItem
				key={row.key}
				message={row.message}
				metaInGroup={row.metaInGroup}
				showActions={row.showActions}
				streaming={row.streaming}
				sessionId={activeSessionId}
				turnTiming={
					row.message.kind === "assistant"
						? row.streaming
							? turnTimings[turnTimings.length - 1]
							: turnTimingByMessageId.get(row.message.id)
						: undefined
				}
				turnStepCount={
					row.message.kind === "assistant"
						? (() => {
								const timing = row.streaming
									? turnTimings[turnTimings.length - 1]
									: turnTimingByMessageId.get(row.message.id);
								const count = timing ? turnInspectors[timing.turnIndex]?.tools.length : 0;
								return count ? count : undefined;
							})()
						: undefined
				}
				turnArtifactCount={
					row.message.kind === "assistant"
						? (() => {
								const timing = row.streaming
									? turnTimings[turnTimings.length - 1]
									: turnTimingByMessageId.get(row.message.id);
								return timing ? (turnMetaByIndex.artifactCounts.get(timing.turnIndex) ?? 0) : 0;
							})()
						: undefined
				}
			/>
		);
	};
	const grouped = useMemo(() => groupProcessRows(rows), [rows]);
	const items: React.ReactNode[] = grouped.map((row) =>
		row.kind === "process" ? (
			renderProcess ? (
				<div key={row.key}>{renderProcess(row)}</div>
			) : (
				<ProcessBlock key={row.key} segment={row}>
					{row.rows.map(renderRow)}
				</ProcessBlock>
			)
		) : (
			renderRow(row)
		),
	);

	return (
		<div className="relative h-full">
			{/* overflow-x-hidden：任何行内容异常超宽都只裁剪，不产生页面级横向滚动条 */}
			{/* scrollbar-gutter:stable：永久保留滚动条槽位——展开折叠组跨过溢出阈值时滚动条出现/消失
			    会挤掉布局宽度，导致居中列（mx-auto max-w-760）整体左右横移；悬浮滚动条模式下无副作用 */}
			{/* relative z-10：无背景；放大状态动画（CenterOrb）在内容列末尾的流内占位，不再覆盖在本层之上 */}
			<div
				ref={scrollRef}
				onScroll={handleScroll}
				onClickCapture={handleSummaryToggle}
				className="chat-scrollbar relative z-10 h-full overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable]"
			>
				<div ref={contentRef} className="mx-auto flex max-w-[760px] flex-col gap-4 px-4 pt-5 pb-10">
					{items}
					{/* 放大状态动画：内容列末尾（最新消息 / Thinking 行下方）的独立块，不覆盖任何文字；
					    原 absolute inset-0 z-20 覆盖整个滚动区正中，会压在历史消息上 */}
					{centerOrbEnabled && <CenterOrb visible={shownWorking} />}
					{transcript.retrying && <RetryNote info={transcript.retrying} />}
					{transcript.modelWait && activeSessionId && (
						<ModelWaitNote key={activeSessionId} info={transcript.modelWait} sessionId={activeSessionId} />
					)}
				</div>
			</div>
			{/* 选中文字浮出菜单：定位在滚动容器内以便判断选区归属（fixed 定位不受父级影响） */}
			<SelectionToolbar containerRef={scrollRef} />
			{!following && (
				<button
					type="button"
					onClick={() => {
						updateFollowing(true);
						pinToBottom(window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");
					}}
					className="absolute bottom-4 left-1/2 z-10 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-surface/95 px-3 py-2 text-xs text-ink-2 shadow-pop backdrop-blur transition-colors hover:bg-hover"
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
				</button>
			)}
		</div>
	);
}
