import { useT } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { CalendarIcon } from "../icons";

/** 左侧导航的「日程」入口：各 bot 定期任务的周历。 */
export function ScheduleNavItem() {
	const t = useT();
	const onPage = useUiStore((s) => s.view === "schedule");
	const settingsOpen = useSettingsStore((s) => s.open);
	const active = onPage && !settingsOpen;
	return (
		<button
			type="button"
			className={`workbench-nav-item${active ? " is-active" : ""}`}
			onClick={() => {
				useKnowledgeStore.getState().close();
				useUiStore.getState().setView("schedule");
			}}
			aria-current={active ? "page" : undefined}
			title={t("schedule.nav")}
			aria-label={t("schedule.nav")}
		>
			<CalendarIcon size={17} />
			<span>{t("schedule.nav")}</span>
		</button>
	);
}
