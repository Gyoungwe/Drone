import { parseBotProposalDetails, type TurnTiming } from "@drone/shared";
import { useT } from "../../i18n";
import { formatDuration } from "../../lib/format";
import { type BotRow, useBotsStore } from "../../stores/bots";
import { selectActiveSession, useSessionsStore } from "../../stores/sessions";
import type { UIToolCall } from "../../stores/transcript";
import { resolveSessionBot } from "../../v2/bot-session";
import { resolveModelDisplay } from "../../v2/composer-menus";
import { BotProposalCard } from "../../v2/conversation/BotProposalCard";
import { extractStudyPlansFromTools, StudyPlanGateCard } from "../../v2/conversation/StudyPlanGateCard";
import { BotAvatar, resolveBotAvatar } from "../bots/BotAvatar";
import { Markdown } from "./Markdown";
import { MetaGroup, type MetaItem } from "./MetaGroup";

/** 助手消息体：单行助手头（bot 名 · 模型 · N 步 · N 项产物）+ 元数据 + Markdown 正文 + 打字指示器 */
const EMPTY_BOT_ROWS: BotRow[] = [];

export function AssistantMessage({
	text,
	thinking,
	tools,
	streaming,
	metaInGroup = false,
	showHeader = true,
	turnTiming,
	turnStepCount,
	turnArtifactCount = 0,
}: {
	text: string;
	thinking: string;
	tools: UIToolCall[];
	streaming?: boolean;
	/** 思考/工具已并入上方合并组（MessageList 合并模式），不再自行包裹 */
	metaInGroup?: boolean;
	/** 是否渲染助手头（Bot 头像/模型/步数）与运行汇总；同轮后续续写段落传 false 避免重复头像 */
	showHeader?: boolean;
	/** Real turn timing derived from transcript boundaries. */
	turnTiming?: TurnTiming;
	/** Total tool steps observed in this turn, including tools rendered in a neighbouring meta group. */
	turnStepCount?: number;
	/** Total deliverables produced in this turn. */
	turnArtifactCount?: number;
}) {
	const t = useT();
	const model = useSessionsStore((s) => s.currentModel);
	const models = useSessionsStore((s) => s.models);
	const sessionBotId = useSessionsStore((s) => selectActiveSession(s)?.botId);
	const botRows = useBotsStore((s) => s.rows ?? EMPTY_BOT_ROWS);
	const mainBot = botRows.find((row) => row.bot.main)?.bot;
	const activeBot = resolveSessionBot(sessionBotId, botRows);
	const displayBot = activeBot ?? mainBot;
	const items: MetaItem[] = [];
	if (!metaInGroup && (thinking || tools.length > 0)) items.push({ thinking, tools });
	const steps = turnStepCount ?? tools.length + (thinking ? 1 : 0);
	const runSummary =
		turnTiming?.endedAt !== undefined
			? t("message.runSummary", {
					duration: formatDuration(turnTiming.endedAt - turnTiming.startedAt),
					count: steps,
				})
			: t("message.stepsSummary", { count: steps });
	const botLabel = displayBot?.name ?? t("message.assistant");
	const modelLabel = model ? resolveModelDisplay(model, models, t).label : undefined;

	const proposals = tools
		.filter((tool) => tool.name === "bot_propose")
		.map((tool) => parseBotProposalDetails(tool.details))
		.filter((item): item is NonNullable<typeof item> => item !== null);
	const studyPlans = extractStudyPlansFromTools(tools);
	return (
		<div className="flex flex-col gap-2">
			{showHeader && (
				<div
					className="flex items-center justify-between gap-2 text-[12px] text-ink-faint"
					data-testid="assistant-header"
				>
					<div className="flex min-w-0 items-center gap-2">
						{displayBot ? (
							<BotAvatar kind={resolveBotAvatar(displayBot.avatar, displayBot.name)} size={24} />
						) : (
							<span
								className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-ink text-[10px] text-on-ink"
								aria-hidden="true"
							>
								✦
							</span>
						)}
						<span className="truncate font-semibold text-ink">{botLabel}</span>
						{modelLabel && (
							<span className="truncate text-[11px] text-ink-faint" title={model?.modelId}>
								{modelLabel}
							</span>
						)}
					</div>
					{(steps > 0 || turnArtifactCount > 0) && (
						<span className="shrink-0 font-mono text-[11px] text-ink-faint tabular-nums">
							{t("message.v2.headerMeta", { steps, artifacts: turnArtifactCount })}
						</span>
					)}
				</div>
			)}
			{showHeader && (turnTiming || tools.length > 0 || thinking) && (
				<div className="assistant-run-summary" data-testid="assistant-run-summary">
					<span className="tabular-nums">{runSummary}</span>
				</div>
			)}
			{items.length > 0 && <MetaGroup items={items} working={Boolean(streaming) && !text} />}
			{proposals.map((proposal) => (
				<BotProposalCard key={`${proposal.draft.id}:${proposal.targetPath}`} details={proposal} />
			))}
			{studyPlans.map((plan) => (
				<StudyPlanGateCard key={`${plan.hypothesisId}:${plan.planSha256}`} details={plan} />
			))}
			{text && <Markdown text={text} streaming={streaming} />}
			{streaming && !text && !thinking && tools.length === 0 && (
				<div className="flex items-center gap-1 text-ink-faint">
					<span className="h-1.5 w-1.5 animate-pulse rounded-full bg-ink-faint" />
					<span className="h-1.5 w-1.5 animate-pulse rounded-full bg-ink-faint [animation-delay:150ms]" />
					<span className="h-1.5 w-1.5 animate-pulse rounded-full bg-ink-faint [animation-delay:300ms]" />
				</div>
			)}
		</div>
	);
}
