import type { SessionMeta } from "@drone/shared";
import { getPi } from "../api";
import type { ContextMenuGroups } from "../components/ui/ContextMenu";
import { useContextMenuStore } from "../components/ui/ContextMenu";
import type { useT } from "../i18n";
import { useProjectsStore } from "../stores/projects";
import { useSessionsStore } from "../stores/sessions";
import { pushToast } from "../stores/toasts";
import { useUiStore } from "../stores/ui";
import { askConfirm } from "./confirm-store";

type T = ReturnType<typeof useT>;

const fail = (error: unknown) =>
	pushToast("error", "contextMenu.failed", String((error as Error)?.message ?? error));

/**
 * 后端只能给已载入的会话改名：未打开的会话先载入、改名后再关掉，并切回原来的活动会话，
 * 右键改名不会把用户带进这个会话。
 */
export async function renameSidebarSession(session: SessionMeta, name: string): Promise<void> {
	const next = name.trim();
	if (!next || next === (session.name ?? "") || !session.sessionFile) return;
	const sessions = useSessionsStore.getState();
	const previousActive = sessions.activeSessionId;
	const wasOpen = sessions.sessions.some((s) => s.sessionId === session.sessionId);
	if (!wasOpen) await sessions.openFromHistory(session.sessionFile);
	// openFromHistory 自己吞错并提示；载入成功时它把新载入的会话设为活动会话
	const loadedId = wasOpen ? session.sessionId : useSessionsStore.getState().activeSessionId;
	if (!loadedId || (!wasOpen && loadedId === previousActive)) return;
	try {
		await getPi().setSessionName(loadedId, next);
		useSessionsStore.getState().updateSessionName(loadedId, next);
		useProjectsStore.setState((state) => ({
			allSessions: state.allSessions.map((m) =>
				m.sessionId === session.sessionId ? { ...m, name: next } : m,
			),
		}));
	} finally {
		if (!wasOpen) {
			await useSessionsStore.getState().closeSession(loadedId);
			if (previousActive) useSessionsStore.getState().switchSession(previousActive);
		}
	}
}

export async function archiveSidebarSession(session: SessionMeta): Promise<void> {
	await getPi().archiveSession(session.sessionId);
	const sessionsState = useSessionsStore.getState();
	if (sessionsState.sessions.some((s) => s.sessionId === session.sessionId)) {
		await sessionsState.closeSession(session.sessionId);
	}
	useProjectsStore.setState((state) => ({
		allSessions: state.allSessions.map((m) =>
			m.sessionId === session.sessionId ? { ...m, archived: true } : m,
		),
	}));
	pushToast("info", "contextMenu.session.archivedToast", session.name ?? session.sessionId);
}

export async function unarchiveSidebarSession(session: SessionMeta): Promise<void> {
	await getPi().unarchiveSession(session.sessionId);
	useProjectsStore.setState((state) => ({
		allSessions: state.allSessions.map((m) =>
			m.sessionId === session.sessionId ? { ...m, archived: false } : m,
		),
	}));
	pushToast("info", "contextMenu.session.unarchivedToast", session.name ?? session.sessionId);
}

/**
 * V2 侧栏会话右键菜单：打开 / 重命名 / 移动到项目… / 归档会话 / 删除（删除前用 V2 确认弹窗确认，不可撤销）。
 * onMove 打开第二级「移动到」菜单（由侧栏在原右键位置展开）。
 */
export function buildSidebarSessionMenu(session: SessionMeta, t: T, onMove?: () => void): ContextMenuGroups {
	const persisted = Boolean(session.sessionFile);
	return [
		[
			{
				id: "open",
				label: t("contextMenu.session.open"),
				disabled: !persisted,
				onSelect: () =>
					void useProjectsStore
						.getState()
						.openSession(session)
						.then(() => useUiStore.getState().setView("chat"))
						.catch(fail),
			},
			{
				id: "rename",
				label: t("contextMenu.tab.rename"),
				disabled: !persisted || Boolean(session.readOnly),
				onSelect: () =>
					useContextMenuStore.getState().askText({
						title: t("contextMenu.session.renameTitle"),
						initial: session.name ?? "",
						confirmLabel: t("contextMenu.tab.rename"),
						onSubmit: (name) => void renameSidebarSession(session, name).catch(fail),
					}),
			},
		],
		[
			{
				id: "move",
				label: t("workbench.v2Sidebar.moveTo"),
				disabled: !persisted || !onMove,
				onSelect: () => onMove?.(),
			},
			{
				id: session.archived ? "unarchive" : "archive",
				label: t(session.archived ? "contextMenu.session.unarchive" : "contextMenu.session.archive"),
				disabled: !persisted || Boolean(session.readOnly),
				onSelect: () =>
					void (session.archived ? unarchiveSidebarSession(session) : archiveSidebarSession(session)).catch(
						fail,
					),
			},
		],
		[
			{
				id: "delete",
				label: t("contextMenu.tab.delete"),
				danger: true,
				disabled: !persisted,
				onSelect: () =>
					void askConfirm({
						title: t("contextMenu.session.deleteTitle", { name: session.name ?? t("projects.untitled") }),
						body: t("contextMenu.session.deleteBody"),
						confirmLabel: t("common.delete"),
						danger: true,
					})
						.then((ok) => (ok ? useProjectsStore.getState().deleteSession(session) : undefined))
						.catch(fail),
			},
		],
	];
}
