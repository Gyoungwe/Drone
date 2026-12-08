import type { BotSummary, RoutineScreeningInfo } from "@drone/shared";
import { HandoffCard } from "../../components/bots/HandoffCard";
import { useHandoff } from "../../components/bots/use-handoff";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { decisionFallbackReasonLabel, useT } from "../../i18n";
import { StatusChip, V2Button } from "../primitives";
import { BotMark, SectionLabel, StatusTag } from "./ScheduleParts";
import { duration, type HistoryRow, shortWhen } from "./schedule-model";

type T = ReturnType<typeof useT>;

function screeningEngineLabel(engine: RoutineScreeningInfo["engine"], t: T): string {
	if (engine === "laya-local") return t("schedule.v2.screening.engineLaya");
	if (engine === "hosted-jev") return t("schedule.v2.screening.engineJev");
	return t("schedule.v2.screening.engineDefault");
}

function ScreeningLine({ screening, t }: { screening: RoutineScreeningInfo; t: T }) {
	const engine = screeningEngineLabel(screening.engine, t);
	if (screening.source === "fallback") {
		const reason = screening.fallbackReason
			? decisionFallbackReasonLabel(screening.fallbackReason, t)
			: t("schedule.v2.screening.fallbackUnknown");
		return (
			<div className="v2-sch-screening" data-testid="v2-schedule-screening">
				<StatusChip tone="warn">{t("schedule.v2.screening.fallback", { engine, reason })}</StatusChip>
			</div>
		);
	}
	const score = screening.score !== undefined ? screening.score.toFixed(2) : "-";
	const threshold = screening.threshold !== undefined ? screening.threshold.toFixed(2) : "-";
	const label = screening.skipped
		? t("schedule.v2.screening.skipped", { engine, score, threshold })
		: t("schedule.v2.screening.pass", { engine, score, threshold });
	const conf =
		screening.confidence !== undefined
			? t("schedule.v2.screening.confidence", { pct: Math.round(screening.confidence * 100) })
			: null;
	return (
		<div className="v2-sch-screening tabular-nums" data-testid="v2-schedule-screening">
			<StatusChip tone={screening.skipped ? "idle" : "ok"}>{label}</StatusChip>
			{conf && <span className="v2-cap-mono">{conf}</span>}
		</div>
	);
}

/** 运行详情：交接记录（任务书与回报）原样用旧界面的 HandoffCard。 */
export function RunDetailModal({ row, onClose }: { row: HistoryRow; onClose: () => void }) {
	const t = useT();
	const handoff = useHandoff(row.handoffId);
	return (
		<EditorialModal
			open
			size="lg"
			title={row.routineName || row.goal}
			subtitle={t("schedule.v2.detailTitle")}
			onClose={onClose}
		>
			<HandoffCard handoff={handoff} running={false} />
		</EditorialModal>
	);
}

/** 一条运行记录：形象 + 日程名 + 结果胶囊 + 时刻 · 用时（试跑加注）+ 摘要；有交接记录的可看详情。 */
export function HistoryItem({
	row,
	bot,
	now,
	onOpen,
}: {
	row: HistoryRow;
	bot: Pick<BotSummary, "avatar" | "name" | "source"> | undefined;
	now: number;
	onOpen: (row: HistoryRow) => void;
}) {
	const t = useT();
	const took = row.startedAt === null ? "" : ` · ${duration(row.at - row.startedAt)}`;
	return (
		<div className="v2-cap-item" data-testid="v2-schedule-history-row">
			<div className="v2-cap-row is-top">
				<BotMark bot={bot ?? { name: row.botName, avatar: undefined, source: "builtin" }} />
				<div className="v2-cap-main">
					<div className="v2-cap-title">
						<span className="v2-cap-name">{row.routineName || row.goal}</span>
						<StatusTag status={row.status} />
						<span className="v2-cap-mono tabular-nums">
							{shortWhen(row.at, now)}
							{took}
							{row.manual ? ` · ${t("schedule.v2.manual")}` : ""}
						</span>
					</div>
					<p className="v2-sch-task">{row.summary}</p>
					{row.screening && <ScreeningLine screening={row.screening} t={t} />}
					<div className="v2-sch-meta">
						{t("schedule.v2.runner")}
						<strong>{row.botName}</strong>
					</div>
				</div>
				{row.handoffId && (
					<V2Button size="sm" onClick={() => onOpen(row)}>
						{t("schedule.v2.details")}
					</V2Button>
				)}
			</div>
		</div>
	);
}

/** 运行记录页签：最近的定时运行（含试跑），新到旧。 */
export function ScheduleHistory({
	rows,
	bots,
	now,
	onOpen,
}: {
	rows: readonly HistoryRow[];
	bots: readonly BotSummary[];
	now: number;
	onOpen: (row: HistoryRow) => void;
}) {
	const t = useT();
	if (!rows.length) return <p className="v2-cap-empty">{t("schedule.v2.historyEmpty")}</p>;
	return (
		<section>
			<SectionLabel
				label={t("schedule.v2.historyTitle")}
				count={t("schedule.v2.historyCount", { n: rows.length })}
			/>
			{rows.map((row) => (
				<HistoryItem
					key={row.id}
					row={row}
					bot={bots.find((bot) => bot.id === row.botId)}
					now={now}
					onOpen={onOpen}
				/>
			))}
		</section>
	);
}
