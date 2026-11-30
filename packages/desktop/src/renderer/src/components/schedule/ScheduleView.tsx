import { useState } from "react";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useUiStore } from "../../stores/ui";
import { Button } from "../ui/Button";
import { PageHeader, PageShell } from "../ui/PageHeader";
import { BackgroundNotice } from "./BackgroundNotice";
import { ScheduleGrid } from "./ScheduleGrid";
import { useScheduleWeek } from "./use-schedule";

/** 从日程跳到 Bot 页并打开这个 bot 的编辑表单（自带的打开只读设定，可复制成自己的再改）。 */
export function openBotEditor(botId: string): void {
	useBotsStore.getState().requestEdit(botId);
	useUiStore.getState().setView("bots");
}

function WeekNav({ offset, onChange }: { offset: number; onChange: (offset: number) => void }) {
	const t = useT();
	return (
		<div className="flex gap-2">
			<Button size="sm" variant="secondary" onClick={() => onChange(offset - 1)}>
				{t("schedule.prevWeek")}
			</Button>
			<Button size="sm" variant="secondary" disabled={offset === 0} onClick={() => onChange(0)}>
				{t("schedule.thisWeek")}
			</Button>
			<Button size="sm" variant="secondary" onClick={() => onChange(offset + 1)}>
				{t("schedule.nextWeek")}
			</Button>
		</div>
	);
}

const dateText = (at: number) => new Date(at).toLocaleDateString();

/** 左侧导航「日程」页：各 bot 的定期任务按周排成只读网格，页顶说明后台任务是否会运行。 */
export function ScheduleView({ now = Date.now() }: { now?: number }) {
	const t = useT();
	const [offset, setOffset] = useState(0);
	const { week, loaded, retry } = useScheduleWeek(offset, now);
	return (
		<PageShell testId="schedule-view">
			<PageHeader
				title={t("schedule.title")}
				description={t("schedule.subtitle")}
				actions={<WeekNav offset={offset} onChange={setOffset} />}
			/>
			{loaded.state === "ready" && <BackgroundNotice bots={loaded.bots} />}
			<p className="mb-2 text-[12px] text-ink-dim">
				{t("schedule.week", { from: dateText(week.from), to: dateText(week.to - 1) })}
			</p>
			{loaded.state === "loading" && <p className="text-[12px] text-ink-faint">{t("schedule.loading")}</p>}
			{loaded.state === "error" && (
				<div className="flex items-center gap-2 text-[12px] text-err" role="alert">
					{t("schedule.loadFailed", { detail: loaded.error })}
					<Button size="sm" onClick={retry}>
						{t("schedule.retry")}
					</Button>
				</div>
			)}
			{loaded.state === "ready" &&
				(loaded.cells.length ? (
					<>
						<ScheduleGrid cells={loaded.cells} days={week.days} now={now} onOpen={openBotEditor} />
						<p className="mt-2 text-[11px] text-ink-faint">{t("schedule.legend")}</p>
					</>
				) : (
					<p className="rounded-xl border border-dashed border-border p-6 text-center text-[12px] text-ink-faint">
						{t("schedule.empty")}
					</p>
				))}
		</PageShell>
	);
}
