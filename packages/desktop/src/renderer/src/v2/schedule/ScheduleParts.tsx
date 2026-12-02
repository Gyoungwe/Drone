import type { BotSummary } from "@drone/shared";
import type { ReactNode } from "react";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { useT } from "../../i18n";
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
			<button type="button" className="v2-cap-btn is-primary is-round" onClick={onCreate}>
				+ {t("schedule.v2.create")}
			</button>
		</header>
	);
}

/** 日历 / 列表 / 运行记录分段 + 搜索 + 按 bot 筛选（与技能页同一套工具条样式）。 */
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
		<div className="v2-cap-toolbar">
			<div className="v2-set-seg" role="tablist">
				{TABS.map((tab) => (
					<button
						key={tab}
						type="button"
						role="tab"
						aria-selected={props.tab === tab}
						className={props.tab === tab ? "is-on" : ""}
						onClick={() => props.onTab(tab)}
					>
						{t(TAB_KEYS[tab])}
						{props.counts[tab] !== undefined && <span className="v2-cap-count">{props.counts[tab]}</span>}
					</button>
				))}
			</div>
			<div className="v2-cap-toolbar-right">
				<input
					className="v2-cap-search"
					type="search"
					value={props.query}
					placeholder={t("schedule.v2.search")}
					aria-label={t("schedule.v2.search")}
					onChange={(e) => props.onQuery(e.target.value)}
				/>
				<select
					className="v2-set-select"
					aria-label={t("schedule.v2.botFilter")}
					value={props.botId}
					onChange={(e) => props.onBot(e.target.value)}
				>
					<option value="">{t("schedule.v2.allBots")}</option>
					{props.bots.map((bot) => (
						<option key={bot.id} value={bot.id}>
							{bot.name}
						</option>
					))}
				</select>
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

/** 运行结果胶囊：完成用绿点，等你定 / 没做成用警示底。 */
export function StatusTag({ status }: { status: HistoryStatus }) {
	const t = useT();
	const tone = status === "pass" ? "is-ok" : warnStatus(status) ? "is-warn" : "";
	return (
		<span className={`v2-sch-tag ${tone}`}>
			<span className="v2-cap-dot" aria-hidden="true" />
			{t(`schedule.v2.status.${status}`)}
		</span>
	);
}
