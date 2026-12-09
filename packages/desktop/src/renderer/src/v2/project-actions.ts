import type { ProjectTrustState, SessionMeta } from "@drone/shared";
import { getPi } from "../api";
import type { ContextMenuGroups } from "../components/ui/ContextMenu";
import { useContextMenuStore } from "../components/ui/ContextMenu";
import type { SidebarProjectGroupData } from "../components/workbench/SidebarSessions";
import type { useT } from "../i18n";
import { useProjectTrustStore } from "../stores/project-trust";
import { useProjectsStore } from "../stores/projects";
import { useSessionsStore } from "../stores/sessions";
import { pushToast } from "../stores/toasts";
import { useUiStore } from "../stores/ui";
import { askConfirm } from "./confirm-store";
import { useMigrateModalStore } from "./projects/migrate-modal-store";
import { type ProjectSort, useSidebarPrefs } from "./sidebar-prefs";

type T = ReturnType<typeof useT>;

const fail = (error: unknown) =>
	pushToast("error", "contextMenu.failed", String((error as Error)?.message ?? error));

/**
 * 把会话移到另一个项目（后端：完整历史分叉到目标目录后删除原会话，见 moveSessionToProject）。
 * 先过目标目录的信任确认；原会话若开着则换成新会话，正在看它时直接打开新会话；最后刷新侧栏列表。
 */
export async function moveSessionTo(
	session: SessionMeta,
	target: { cwd: string; label: string },
): Promise<void> {
	if (!session.sessionFile || session.cwd === target.cwd) return;
	const pi = getPi();
	if (!(await pi.ensureProjectTrust(target.cwd))) return;
	const { sessionFile } = await pi.moveSessionToProject(session.sessionId, session.sessionFile, target.cwd);
	const sessions = useSessionsStore.getState();
	const wasActive = sessions.activeSessionId === session.sessionId;
	if (sessions.sessions.some((s) => s.sessionId === session.sessionId))
		await sessions.closeSession(session.sessionId);
	if (wasActive) await useSessionsStore.getState().openFromHistory(sessionFile);
	await useProjectsStore.getState().load();
	pushToast("info", "workbench.v2Sidebar.moved", target.label);
}

/** 「移动到项目…」的第二级菜单：列出其他项目，在原右键位置打开 */
export function buildMoveMenu(
	session: SessionMeta,
	groups: readonly SidebarProjectGroupData[],
): ContextMenuGroups {
	return [
		groups
			.filter((g) => g.cwd !== session.cwd)
			.map((g) => ({
				id: `move:${g.cwd}`,
				label: g.label,
				onSelect: () => void moveSessionTo(session, { cwd: g.cwd, label: g.label }).catch(fail),
			})),
	];
}

/** 在该项目起一份新会话草稿并切到聊天（侧栏菜单与项目空间共用） */
export function startTaskIn(cwd: string): void {
	useUiStore.getState().setView("chat");
	useSessionsStore.getState().createDraftSession(cwd);
}

/** 「打开项目空间」：先选中该项目，再切到项目空间页 */
export function openProjectSpace(cwd: string): void {
	useProjectsStore.getState().select(cwd);
	useUiStore.getState().setView("projects");
}

function renameProject(group: SidebarProjectGroupData, t: T): void {
	useContextMenuStore.getState().askText({
		title: t("workbench.v2Sidebar.renameProject"),
		initial: group.label,
		confirmLabel: t("workbench.v2Sidebar.rename"),
		onSubmit: (name) => useSidebarPrefs.getState().setAlias(group.cwd, name),
	});
}

function deleteProject(group: SidebarProjectGroupData, t: T): void {
	void askConfirm({
		title: t("workbench.v2Sidebar.deleteTitle", { name: group.label }),
		body: t("workbench.v2Sidebar.deleteBody"),
		confirmLabel: t("common.delete"),
		danger: true,
	})
		.then((ok) => (ok ? useProjectsStore.getState().deleteProject(group.cwd) : undefined))
		.catch(fail);
}

/**
 * 信任 / 取消信任：都只是重新弹信任确认，由用户在信任窗里作答（菜单本身不改信任）。
 * 现状没读到（查询失败）就不给这一项，免得把「未知」当成「已信任」显示成「取消信任」。
 */
function trustMenuItems(group: SidebarProjectGroupData, trust: ProjectTrustState | undefined, t: T) {
	if (!trust) return [];
	return [
		{
			id: "trust",
			label: t(trust.trusted ? "workbench.v2Sidebar.untrustProject" : "workbench.v2Sidebar.trustProject"),
			onSelect: () => void useProjectTrustStore.getState().review(group.cwd).catch(fail),
		},
	];
}

/** 右键打开项目菜单：先用已知缓存同步弹出（避免等待 IPC 导致右键无响应），再只读刷新一次信任现状就地更新。 */
export async function openProjectMenu(x: number, y: number, group: SidebarProjectGroupData, t: T) {
	const menuStore = useContextMenuStore.getState();
	const cached = group.daily ? undefined : useProjectTrustStore.getState().states[group.cwd];
	menuStore.open(x, y, buildProjectMenu(group, t, cached));
	if (group.daily) return;
	const opened = useContextMenuStore.getState().menu;
	const trust = await useProjectTrustStore
		.getState()
		.refresh(group.cwd)
		.catch(() => undefined);
	if (useContextMenuStore.getState().menu !== opened) return;
	if (Boolean(trust) !== Boolean(cached) || trust?.trusted !== cached?.trusted) {
		useContextMenuStore.getState().open(x, y, buildProjectMenu(group, t, trust));
	}
}

/** 项目右键菜单：在此新建任务 / 打开项目空间 / 在访达中显示 / 重命名 / 从列表移除 / 信任 / 删除项目（日常空间只有前三项）。 */
export function buildProjectMenu(
	group: SidebarProjectGroupData,
	t: T,
	trust?: ProjectTrustState,
): ContextMenuGroups {
	const open: ContextMenuGroups[number] = [
		{ id: "newTask", label: t("workbench.v2Sidebar.newTaskHere"), onSelect: () => startTaskIn(group.cwd) },
		{
			id: "openSpace",
			label: t("workbench.v2Sidebar.openProjectSpace"),
			onSelect: () => openProjectSpace(group.cwd),
		},
		{
			id: "reveal",
			label: t("workbench.v2Sidebar.reveal"),
			onSelect: () => void getPi().fileAction("reveal", group.cwd, group.cwd, null).catch(fail),
		},
	];
	if (group.daily) return [open];
	return [
		open,
		[
			{ id: "rename", label: t("workbench.v2Sidebar.rename"), onSelect: () => renameProject(group, t) },
			{
				id: "migrate",
				label: t("workbench.v2Projects.migrateAction"),
				onSelect: () => {
					openProjectSpace(group.cwd);
					useMigrateModalStore.getState().open(group.cwd);
				},
			},
			{
				id: "hide",
				label: t("workbench.v2Sidebar.hide"),
				onSelect: () => useSidebarPrefs.getState().hide(group.cwd),
			},
			...trustMenuItems(group, trust, t),
		],
		[
			{
				id: "delete",
				label: t("workbench.v2Sidebar.deleteProject"),
				danger: true,
				onSelect: () => deleteProject(group, t),
			},
		],
	];
}

const SORT_LABELS: Record<ProjectSort, "sortRecent" | "sortName" | "sortCount"> = {
	recent: "sortRecent",
	name: "sortName",
	count: "sortCount",
};

/** 排列方式菜单（单选，当前项打勾） */
export function buildSortMenu(current: ProjectSort, t: T): ContextMenuGroups {
	return [
		(Object.keys(SORT_LABELS) as ProjectSort[]).map((sort) => ({
			id: `sort:${sort}`,
			label: t(`workbench.v2Sidebar.${SORT_LABELS[sort]}`),
			checked: sort === current,
			onSelect: () => useSidebarPrefs.getState().setSort(sort),
		})),
	];
}
