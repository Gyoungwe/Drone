import { useT } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { MemoryIcon } from "../icons";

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
