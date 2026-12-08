import type { BotSummary } from "@drone/shared";
import type { ReactNode } from "react";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { useT } from "../../i18n";
import { Select, StatusChip, UnderlineTabs, V2Button } from "../primitives";
import { type HistoryStatus, warnStatus } from "./schedule-model";

export type ScheduleTab = "calendar" | "list" | "history";
const TABS: readonly ScheduleTab[] = ["calendar", "list", "history"];
const TAB_KEYS = {
	calendar: "schedule.v2.tabCalendar",
	list: "schedule.v2.tabList",
	history: "schedule.v2.tabHistory",
} as const;

export function PageHead({ onCreate }: { onCreate: () => void }) {
	const t = useT();
	return (
		<header className="v2-cap-head">
			<div>
				<h1 className="v2-cap-h1">{t("schedule.title")}</h1>
				<p className="v2-cap-sub">{t("schedule.v2.subtitle")}</p>
			</div>
			<V2Button size="sm" variant="primary" onClick={onCreate}>
				+ {t("schedule.v2.create")}
			</V2Button>
		</header>
	);
}

/** 日历 / 列表 / 运行记录 1px 下划线页签 + 搜索 + 按 bot 筛选。 */
export function Toolbar(props: {
	tab: ScheduleTab;
	onTab: (tab: ScheduleTab) => void;
	counts: Partial<Record<ScheduleTab, number>>;
	query: string;
	onQuery: (q: string) => void;
	botId: string;
	onBot: (id: string) => void;
	bots: readonly BotSummary[];
}) {
	const t = useT();
	return (
		<div className="v2-cap-toolbar v2-sch-toolbar">
			<UnderlineTabs
				className="v2-sch-tabs"
				ariaLabel={t("schedule.title")}
				value={props.tab}
				tabs={TABS.map((tab) => ({
					id: tab,
					label: t(TAB_KEYS[tab]),
					count: props.counts[tab],
				}))}
				onChange={props.onTab}
			/>
			<div className="v2-cap-toolbar-right">
				<input
					className="v2-cap-search"
					type="search"
					value={props.query}
					placeholder={t("schedule.v2.search")}
					aria-label={t("schedule.v2.search")}
					onChange={(e) => props.onQuery(e.target.value)}
				/>
				<Select
					size="sm"
					label={t("schedule.v2.botFilter")}
					value={props.botId}
					options={[
						{ value: "", label: t("schedule.v2.allBots") },
						...props.bots.map((bot) => ({ value: bot.id, label: bot.name })),
					]}
					onChange={props.onBot}
				/>
			</div>
		</div>
	);
}

/** 分组小标题：左文字，右等宽计数。 */
export function SectionLabel({ label, count }: { label: ReactNode; count: ReactNode }) {
	return (
		<div className="v2-sch-section">
			<span>{label}</span>
			<span className="tabular-nums">{count}</span>
		</div>
	);
}

/** 34px 细线方框里的昆虫形象（日程行与运行记录共用），右下角圆点 = 是否在跑。 */
export function BotMark({ bot, on }: { bot: Pick<BotSummary, "avatar" | "name" | "source">; on?: boolean }) {
	return (
		<span className="v2-sch-mark">
			<BotAvatar kind={resolveBotAvatar(bot.avatar, bot.name)} size={24} />
			{on !== undefined && <span className={`v2-sch-mark-dot${on ? " is-on" : ""}`} aria-hidden="true" />}
		</span>
	);
}

/** 运行结果状态：完成用绿点，等你定 / 没做成用警示色。 */
export function StatusTag({ status }: { status: HistoryStatus }) {
	const t = useT();
	const tone = status === "pass" ? "ok" : warnStatus(status) ? "warn" : "idle";
	return <StatusChip tone={tone}>{t(`schedule.v2.status.${status}`)}</StatusChip>;
}
