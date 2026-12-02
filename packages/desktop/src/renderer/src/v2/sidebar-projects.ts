import type { SessionMeta } from "@drone/shared";
import type { SidebarProjectGroupData } from "../components/workbench/SidebarSessions";
import type { SidebarPrefs } from "./sidebar-prefs";

const lastActive = (sessions: readonly SessionMeta[]) =>
	sessions.reduce((max, s) => Math.max(max, s.modifiedAt ?? s.createdAt), 0);

/**
 * V2 侧栏项目排列：日常空间固定在最前；从列表移除的项目隐藏，直到它在移除之后又有会话活动；
 * 有显示名的用显示名；其余按偏好排序（最近活动 / 名称 / 会话数），并列时按最近活动。
 */
export function arrangeProjectGroups(
	groups: readonly SidebarProjectGroupData[],
	prefs: Pick<SidebarPrefs, "sort" | "aliases" | "hidden">,
	locale: string,
): SidebarProjectGroupData[] {
	const visible = groups
		.filter((g) => g.daily || !(g.cwd in prefs.hidden) || lastActive(g.sessions) > (prefs.hidden[g.cwd] ?? 0))
		.map((g) => (g.daily || !prefs.aliases[g.cwd] ? g : { ...g, label: prefs.aliases[g.cwd] ?? g.label }));
	const daily = visible.filter((g) => g.daily);
	const projects = visible.filter((g) => !g.daily);
	const byRecent = (a: SidebarProjectGroupData, b: SidebarProjectGroupData) =>
		lastActive(b.sessions) - lastActive(a.sessions);
	const compare: Record<
		SidebarPrefs["sort"],
		(a: SidebarProjectGroupData, b: SidebarProjectGroupData) => number
	> = {
		recent: byRecent,
		name: (a, b) => a.label.localeCompare(b.label, locale) || byRecent(a, b),
		count: (a, b) => b.sessions.length - a.sessions.length || byRecent(a, b),
	};
	return [...daily, ...[...projects].sort(compare[prefs.sort])];
}
