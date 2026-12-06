import type { UpcomingRun, WaitRecord } from "@drone/shared";
import type { ReactNode } from "react";
import { useT } from "../../i18n";
import { V2Button } from "../primitives";
import type { ManualSchedulePlan } from "./manual-plans";
import type { CalendarUnit, MonthCursor } from "./ScheduleCalendar";
import { ScheduleCalendarView } from "./ScheduleCalendarView";
import type { EditorTarget } from "./ScheduleEditor";
import { ScheduleHistory } from "./ScheduleHistory";
import { type ScheduleTab, SectionLabel } from "./ScheduleParts";
import { type RowEnv, ScheduleRow } from "./ScheduleRow";
import { type HistoryRow, type monthGrid, nextRun, runMatches, type ScheduleItem } from "./schedule-model";
import type { useScheduleData } from "./use-schedule-data";
import { WaitEventCard, type WaitRowEnv } from "./WaitEventCard";

export type QuickCreateTarget = {
	day: number;
	startTime?: string;
	editingPlan?: ManualSchedulePlan | null;
};

export interface SchedulePageStateView {
	tab: ScheduleTab;
	calUnit: CalendarUnit;
	setCalUnit: (v: CalendarUnit) => void;
	cursor: MonthCursor;
	setCursor: (v: MonthCursor) => void;
	selected: number;
	setSelected: (v: number) => void;
	query: string;
	setEditor: (v: EditorTarget | null) => void;
	setQuickCreate: (v: QuickCreateTarget | null) => void;
	setDetail: (v: HistoryRow | null) => void;
}

export type ScheduleTabBodyProps = {
	page: SchedulePageStateView;
	grid: ReturnType<typeof monthGrid>;
	data: ReturnType<typeof useScheduleData>;
	items: readonly ScheduleItem[];
	waits: readonly WaitRecord[];
	upcoming: readonly UpcomingRun[];
	history: readonly HistoryRow[];
	now: number;
	running: ReadonlySet<string>;
	busy: ReadonlySet<string>;
	waitEnv: WaitRowEnv;
	onRun: (item: ScheduleItem) => void;
	onToggle: (item: ScheduleItem, enabled: boolean) => void;
};

function makeRenderers(props: ScheduleTabBodyProps) {
	const env: RowEnv = {
		now: props.now,
		running: props.running,
		busy: props.busy,
		onRun: props.onRun,
		onEdit: (item) => props.page.setEditor({ kind: "edit", item }),
		onToggle: props.onToggle,
	};
	const row = (item: ScheduleItem) => (
		<ScheduleRow
			key={item.key}
			item={item}
			next={nextRun(item, props.upcoming, props.now)}
			last={props.history.find((h) => runMatches(item, h))}
			env={env}
		/>
	);
	const waitRow = (wait: WaitRecord) => (
		<WaitEventCard
			key={wait.id}
			wait={wait}
			bot={props.data.bots.find((bot) => bot.id === wait.botId)}
			env={props.waitEnv}
		/>
	);
	return { row, waitRow };
}

function ListView({
	items,
	waits,
	total,
	row,
	waitRow,
}: {
	items: readonly ScheduleItem[];
	waits: readonly WaitRecord[];
	total: number;
	row: (item: ScheduleItem) => ReactNode;
	waitRow: (wait: WaitRecord) => ReactNode;
}) {
	const t = useT();
	if (!items.length && !waits.length)
		return <p className="v2-cap-empty">{t(total ? "schedule.v2.noMatch" : "schedule.v2.listEmpty")}</p>;
	const active = items.filter((item) => item.entry.enabled);
	const paused = items.filter((item) => !item.entry.enabled);
	return (
		<>
			{active.length > 0 && <SectionLabel label={t("schedule.v2.groupActive")} count={active.length} />}
			{active.map(row)}
			{waits.length > 0 && <SectionLabel label={t("schedule.v2.groupWaits")} count={waits.length} />}
			{waits.map(waitRow)}
			{paused.length > 0 && <SectionLabel label={t("schedule.v2.groupPaused")} count={paused.length} />}
			{paused.map(row)}
		</>
	);
}

export function ScheduleTabBody(props: ScheduleTabBodyProps) {
	const t = useT();
	if (props.data.error) {
		return (
			<div className="v2-cap-error" role="alert">
				{t("schedule.v2.loadFailed", { detail: props.data.error })}{" "}
				<V2Button size="sm" onClick={props.data.retry}>
					{t("schedule.v2.retry")}
				</V2Button>
			</div>
		);
	}
	const { row, waitRow } = makeRenderers(props);
	if (props.page.tab === "list") {
		return (
			<ListView
				items={props.items}
				waits={props.waits}
				total={props.data.items.length + props.data.waits.length}
				row={row}
				waitRow={waitRow}
			/>
		);
	}
	if (props.page.tab === "history") {
		return (
			<ScheduleHistory
				rows={props.history}
				bots={props.data.bots}
				now={props.now}
				onOpen={props.page.setDetail}
			/>
		);
	}
	return (
		<ScheduleCalendarView
			calUnit={props.page.calUnit}
			onCalUnit={props.page.setCalUnit}
			cursor={props.page.cursor}
			onCursor={props.page.setCursor}
			selected={props.page.selected}
			onSelect={props.page.setSelected}
			query={props.page.query}
			grid={props.grid}
			items={props.items}
			waits={props.waits}
			upcoming={props.upcoming}
			history={props.history}
			now={props.now}
			row={row}
			waitRow={waitRow}
			bots={props.data.bots}
			onOpenDetail={props.page.setDetail}
			onQuickCreate={(day, startTime) => props.page.setQuickCreate({ day, startTime })}
			onEditManualPlan={(plan) => props.page.setQuickCreate({ day: props.page.selected, editingPlan: plan })}
		/>
	);
}
