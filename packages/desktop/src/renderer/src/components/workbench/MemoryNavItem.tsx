import { useT } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { CalendarIcon } from "../icons";

function SmartphoneNavIcon() {
	return (
		<svg
			width="17"
			height="17"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.75"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<rect x="6" y="2.5" width="12" height="19" rx="2.5" />
			<line x1="12" y1="18" x2="12.01" y2="18" />
		</svg>
	);
}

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

/** 左侧导航的「手机互联」入口：紧邻「日程」下方，进入 V2 整页手机互联工作台。 */
export function MobileLinkNavItem() {
	const t = useT();
	const onPage = useUiStore((s) => s.view === "mobile");
	const settingsOpen = useSettingsStore((s) => s.open);
	const active = onPage && !settingsOpen;
	const label = t("mobileV2.settings.title");
	return (
		<button
			type="button"
			className={`workbench-nav-item${active ? " is-active" : ""}`}
			data-testid="workbench-nav-mobile"
			onClick={() => {
				useKnowledgeStore.getState().close();
				useUiStore.getState().setView("mobile");
			}}
			aria-current={active ? "page" : undefined}
			title={label}
			aria-label={label}
		>
			<SmartphoneNavIcon />
			<span>{label}</span>
		</button>
	);
}
