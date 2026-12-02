import { useT } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { CalendarIcon, MemoryIcon } from "../icons";

/** 打开记忆页（导航入口与设置页「去记忆页清空」共用）。 */
export function openMemoryPage(): void {
	useKnowledgeStore.getState().close();
	useUiStore.getState().setView("memory");
}

/** 左侧导航的「记忆」入口：两层记忆的整页（不依赖当前会话）。 */
export function MemoryNavItem() {
	const t = useT();
	const onPage = useUiStore((s) => s.view === "memory");
	const settingsOpen = useSettingsStore((s) => s.open);
	const active = onPage && !settingsOpen;
	return (
		<button
			type="button"
			className={`workbench-nav-item${active ? " is-active" : ""}`}
			onClick={openMemoryPage}
			aria-current={active ? "page" : undefined}
			title={t("memoryPage.nav")}
			aria-label={t("memoryPage.nav")}
		>
			<MemoryIcon size={17} />
			<span>{t("memoryPage.nav")}</span>
		</button>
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

/** bot 模式在一级入口之后的两项：日程、记忆（V2 把记忆并进「知识与记忆」，memory=false 不单列）。 */
export function BotModeNavItems({ memory = true }: { memory?: boolean }) {
	return (
		<>
			<ScheduleNavItem />
			{memory && <MemoryNavItem />}
		</>
	);
}
