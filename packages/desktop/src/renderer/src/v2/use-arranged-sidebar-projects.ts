import { useMemo, useState } from "react";
import { useSidebarSessionsData } from "../components/workbench/SidebarSessions";
import { useI18nStore } from "../i18n";
import { useSessionsStore } from "../stores/sessions";
import { useSidebarPrefs } from "./sidebar-prefs";
import { arrangeProjectGroups } from "./sidebar-projects";

/** 桌面侧栏与移动端抽屉共用的项目分组排序 + 展开态 Hook。 */
export function useArrangedSidebarProjects() {
	const language = useI18nStore((s) => s.language);
	const { running, groups, liveOf } = useSidebarSessionsData();
	const sort = useSidebarPrefs((s) => s.sort);
	const aliases = useSidebarPrefs((s) => s.aliases);
	const hidden = useSidebarPrefs((s) => s.hidden);
	const arranged = useMemo(
		() => arrangeProjectGroups(groups, { sort, aliases, hidden }, language === "zh" ? "zh-CN" : "en"),
		[groups, sort, aliases, hidden, language],
	);
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const activeCwd = useSessionsStore((s) => s.cwd);
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const isOpen = (cwd: string, index: number) => expanded[cwd] ?? (cwd === activeCwd || index < 2);
	const toggleOpen = (cwd: string, index: number) =>
		setExpanded((prev) => ({ ...prev, [cwd]: !isOpen(cwd, index) }));

	return { running, arranged, liveOf, activeSessionId, isOpen, toggleOpen };
}
