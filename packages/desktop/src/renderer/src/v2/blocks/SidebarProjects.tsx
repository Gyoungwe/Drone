import type { SessionMeta } from "@drone/shared";
import { type DragEvent, type MouseEvent, useMemo, useState } from "react";
import { ChevronRightIcon, CoffeeIcon, PlusIcon, ProjectsIcon, SortIcon } from "../../components/icons";
import { useContextMenuStore } from "../../components/ui/ContextMenu";
import {
	type SidebarProjectGroupData,
	useSidebarSessionsData,
} from "../../components/workbench/SidebarSessions";
import { useI18nStore, useT } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { buildMoveMenu, buildProjectMenu, buildSortMenu, moveSessionTo } from "../project-actions";
import { buildSidebarSessionMenu } from "../session-menu";
import { useSidebarPrefs } from "../sidebar-prefs";
import { arrangeProjectGroups } from "../sidebar-projects";

const SESSIONS_PER_PROJECT = 5;
/** 拖动会话时 dataTransfer 里的类型：值为 sessionId */
export const SESSION_DRAG_TYPE = "application/x-drone-session";

type Live = "running" | "awaiting" | undefined;

function SessionRow({
	session,
	active,
	live,
	onMenu,
}: {
	session: SessionMeta;
	active: boolean;
	live: Live;
	onMenu: (event: MouseEvent, session: SessionMeta) => void;
}) {
	const t = useT();
	const open = () => {
		if (!session.sessionFile) return;
		useKnowledgeStore.getState().close();
		void useProjectsStore
			.getState()
			.openSession(session)
			.then(() => useUiStore.getState().setView("chat"));
	};
	return (
		<li>
			<button
				type="button"
				draggable={Boolean(session.sessionFile)}
				onDragStart={(e) => {
					e.dataTransfer.setData(SESSION_DRAG_TYPE, session.sessionId);
					e.dataTransfer.effectAllowed = "move";
				}}
				onClick={open}
				onContextMenu={(e) => onMenu(e, session)}
				className={`v2-side-session${active ? " is-active" : ""}`}
				title={session.name ?? t("projects.untitled")}
			>
				{live === "running" && <span className="session-live-spin shrink-0" aria-hidden="true" />}
				{live === "awaiting" && <span className="session-live-dot shrink-0" aria-hidden="true" />}
				<span className="v2-side-session-name">{session.name ?? t("projects.untitled")}</span>
			</button>
		</li>
	);
}

function ProjectsHeader() {
	const t = useT();
	const sort = useSidebarPrefs((s) => s.sort);
	const openSortMenu = (e: MouseEvent<HTMLButtonElement>) => {
		const r = e.currentTarget.getBoundingClientRect();
		useContextMenuStore.getState().open(r.left, r.bottom + 4, buildSortMenu(sort, t));
	};
	return (
		<div className="v2-side-head">
			<h3 className="workbench-nav-group">{t("workbench.nav.projectsGroup")}</h3>
			<div className="v2-side-tools">
				<button
					type="button"
					className="v2-side-all"
					onClick={() => {
						useKnowledgeStore.getState().close();
						useUiStore.getState().setView("projects");
					}}
				>
					{t("workbench.nav.projectsAll")}
				</button>
				<button
					type="button"
					className="v2-side-tool"
					onClick={openSortMenu}
					title={t("workbench.v2Sidebar.sort")}
					aria-label={t("workbench.v2Sidebar.sort")}
				>
					<SortIcon size={14} />
				</button>
				<button
					type="button"
					className="v2-side-tool"
					onClick={() => void useProjectsStore.getState().addProject()}
					title={t("workbench.v2Sidebar.newProject")}
					aria-label={t("workbench.v2Sidebar.newProject")}
				>
					<PlusIcon size={14} />
				</button>
			</div>
		</div>
	);
}

/** 项目行可接收拖入的会话：悬停高亮，放下即移动（同项目不响应） */
function useSessionDrop(
	group: SidebarProjectGroupData,
	findSession: (id: string) => SessionMeta | undefined,
) {
	const [over, setOver] = useState(false);
	const accepts = (e: DragEvent) => e.dataTransfer.types.includes(SESSION_DRAG_TYPE);
	return {
		over,
		onDragOver: (e: DragEvent) => {
			if (!accepts(e)) return;
			e.preventDefault();
			e.dataTransfer.dropEffect = "move";
			setOver(true);
		},
		onDragLeave: () => setOver(false),
		onDrop: (e: DragEvent) => {
			setOver(false);
			const session = findSession(e.dataTransfer.getData(SESSION_DRAG_TYPE));
			if (!session || session.cwd === group.cwd) return;
			e.preventDefault();
			void moveSessionTo(session, { cwd: group.cwd, label: group.label }).catch((error: unknown) =>
				pushToast("error", "contextMenu.failed", String((error as Error)?.message ?? error)),
			);
		},
	};
}

function ProjectGroup({
	group,
	open,
	onToggle,
	activeSessionId,
	liveOf,
	onSessionMenu,
	findSession,
}: {
	group: SidebarProjectGroupData;
	open: boolean;
	onToggle: () => void;
	activeSessionId: string | null;
	liveOf: (id: string) => Live;
	onSessionMenu: (event: MouseEvent, session: SessionMeta) => void;
	findSession: (id: string) => SessionMeta | undefined;
}) {
	const t = useT();
	const drop = useSessionDrop(group, findSession);
	const Icon = group.daily ? CoffeeIcon : ProjectsIcon;
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: drop target is a pointer shortcut; the keyboard path is the session menu's 移动到项目…
		<div
			className={`v2-side-project${drop.over ? " is-drop" : ""}`}
			onDragOver={drop.onDragOver}
			onDragLeave={drop.onDragLeave}
			onDrop={drop.onDrop}
			data-testid="v2-side-project"
		>
			<button
				type="button"
				className="v2-side-project-row"
				title={group.cwd}
				aria-expanded={open}
				onClick={onToggle}
				onContextMenu={(e) => {
					e.preventDefault();
					useContextMenuStore.getState().open(e.clientX, e.clientY, buildProjectMenu(group, t));
				}}
			>
				<ChevronRightIcon size={12} className={`v2-side-chevron${open ? " is-open" : ""}`} />
				<Icon size={14} className="shrink-0 text-ink-dim" />
				<span className="v2-side-project-name">{group.label}</span>
			</button>
			{open && group.sessions.length > 0 && (
				<ul className="v2-side-sessions">
					{group.sessions.slice(0, SESSIONS_PER_PROJECT).map((s) => (
						<SessionRow
							key={s.sessionId}
							session={s}
							active={s.sessionId === activeSessionId}
							live={liveOf(s.sessionId)}
							onMenu={onSessionMenu}
						/>
					))}
				</ul>
			)}
		</div>
	);
}

/**
 * V2 侧栏「项目」区：标题右侧排列方式 / 新建项目；项目行右键菜单；会话右键菜单含「移动到项目…」，
 * 会话可拖到任一项目行完成移动。排列 / 显示名 / 移除记在 sidebar-prefs（只存本机）。
 */
export function SidebarProjects() {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const { running, groups, liveOf } = useSidebarSessionsData();
	const sort = useSidebarPrefs((s) => s.sort);
	const aliases = useSidebarPrefs((s) => s.aliases);
	const hidden = useSidebarPrefs((s) => s.hidden);
	const arranged = useMemo(
		() => arrangeProjectGroups(groups, { sort, aliases, hidden }, language === "zh" ? "zh-CN" : "en"),
		[groups, sort, aliases, hidden, language],
	);
	const allSessions = useProjectsStore((s) => s.allSessions);
	const findSession = (id: string) => allSessions.find((s) => s.sessionId === id);
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const activeCwd = useSessionsStore((s) => s.cwd);
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const isOpen = (cwd: string, index: number) => expanded[cwd] ?? (cwd === activeCwd || index < 2);
	const onSessionMenu = (e: MouseEvent, session: SessionMeta) => {
		e.preventDefault();
		const { clientX: x, clientY: y } = e;
		const menu = useContextMenuStore.getState();
		menu.open(
			x,
			y,
			buildSidebarSessionMenu(session, t, () => menu.open(x, y, buildMoveMenu(session, arranged))),
		);
	};
	return (
		<div className="workbench-nav-sessions v2-side" data-testid="v2-sidebar-projects">
			{running.length > 0 && (
				<div className="v2-side-running">
					<h3 className="workbench-nav-group">{t("projects.running")}</h3>
					<ul className="v2-side-sessions is-flat">
						{running.map((s) => (
							<SessionRow
								key={s.sessionId}
								session={s}
								active={s.sessionId === activeSessionId}
								live={liveOf(s.sessionId)}
								onMenu={onSessionMenu}
							/>
						))}
					</ul>
				</div>
			)}
			<ProjectsHeader />
			{arranged.length === 0 ? (
				<p className="v2-side-empty">{t("workbench.nav.projectsEmpty")}</p>
			) : (
				arranged.map((group, index) => (
					<ProjectGroup
						key={group.cwd}
						group={group}
						open={isOpen(group.cwd, index)}
						onToggle={() => setExpanded((prev) => ({ ...prev, [group.cwd]: !isOpen(group.cwd, index) }))}
						activeSessionId={activeSessionId}
						liveOf={liveOf}
						onSessionMenu={onSessionMenu}
						findSession={findSession}
					/>
				))
			)}
		</div>
	);
}
