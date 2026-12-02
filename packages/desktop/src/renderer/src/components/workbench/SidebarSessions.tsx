import { groupRunningFirst, type SessionMeta } from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { useI18nStore, useT } from "../../i18n";
import { getDailyDirCached, isDailyCwd } from "../../lib/daily";
import { relativeTime } from "../../lib/relative-time";
import { useAskCountsStore } from "../../stores/ask-counts";
import { useKnowledgeStore } from "../../stores/knowledge";
import { deriveProjects, useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { ChevronRightIcon, CoffeeIcon, ProjectsIcon } from "../icons";
import { type ContextMenuGroups, contextMenuHandler } from "../ui/ContextMenu";

/** 会话右键菜单构建器：由外壳注入（V2 传入；旧界面不传 = 无右键菜单） */
export type SessionMenuBuilder = (session: SessionMeta) => ContextMenuGroups;

const SESSIONS_PER_PROJECT = 5;

/**
 * Sidebar labels: the folder name, "根目录" for "/", and `parent/name` when two projects share a name
 * (two "workspace" rows are otherwise indistinguishable).
 */
export function projectDisplayNames(
	projects: readonly { cwd: string; name: string }[],
	rootLabel: string,
): Map<string, string> {
	const base = (project: { cwd: string; name: string }) => {
		const trimmed = project.cwd.replace(/[\\/]+$/u, "");
		return trimmed === "" ? rootLabel : project.name || trimmed.split(/[\\/]/u).pop() || rootLabel;
	};
	const counts = new Map<string, number>();
	for (const project of projects) counts.set(base(project), (counts.get(base(project)) ?? 0) + 1);
	return new Map(
		projects.map((project) => {
			const name = base(project);
			if ((counts.get(name) ?? 0) < 2) return [project.cwd, name];
			const parts = project.cwd.replace(/[\\/]+$/u, "").split(/[\\/]/u);
			const parent = parts.length >= 2 ? parts[parts.length - 2] : "";
			return [project.cwd, parent ? `${parent}/${name}` : name];
		}),
	);
}

function SidebarSessionItem({
	session,
	active,
	live,
	counts,
	sessionMenu,
}: {
	session: SessionMeta;
	active: boolean;
	live?: "running" | "awaiting";
	counts: boolean;
	sessionMenu?: SessionMenuBuilder;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const openSession = useProjectsStore((s) => s.openSession);
	const setView = useUiStore((s) => s.setView);
	const closeKnowledge = useKnowledgeStore((s) => s.close);
	return (
		<li>
			<button
				type="button"
				onContextMenu={sessionMenu ? contextMenuHandler(() => sessionMenu(session)) : undefined}
				className={`group flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[12px] leading-5 transition-colors ${
					active ? "bg-hover font-medium text-ink" : "font-normal text-ink-2 hover:bg-hover hover:text-ink"
				}`}
				title={session.name ?? t("projects.untitled")}
				onClick={() => {
					if (!session.sessionFile) return;
					closeKnowledge();
					void openSession(session).then(() => setView("chat"));
				}}
			>
				{live === "running" && <span className="session-live-spin shrink-0" aria-hidden="true" />}
				{live === "awaiting" && <span className="session-live-dot shrink-0" aria-hidden="true" />}
				<span className="min-w-0 flex-1 truncate">{session.name ?? t("projects.untitled")}</span>
				{counts && (
					<span className="shrink-0 text-[11px] tabular-nums text-ink-faint">
						{relativeTime(session.modifiedAt ?? session.createdAt, language)}
					</span>
				)}
			</button>
		</li>
	);
}

interface SidebarProjectGroupData {
	cwd: string;
	label: string;
	daily: boolean;
	sessions: SessionMeta[];
	count: number;
}

function SidebarProjectGroup({
	group,
	open,
	activeGroup,
	activeSessionId,
	liveOf,
	onToggle,
	onOpenProject,
	counts,
	sessionMenu,
}: {
	group: SidebarProjectGroupData;
	open: boolean;
	activeGroup: boolean;
	activeSessionId: string | null;
	liveOf: (sessionId: string) => "running" | "awaiting" | undefined;
	onToggle: () => void;
	onOpenProject: () => void;
	counts: boolean;
	sessionMenu?: SessionMenuBuilder;
}) {
	const t = useT();
	const shown = group.sessions.slice(0, SESSIONS_PER_PROJECT);
	const hasMore = group.sessions.length > SESSIONS_PER_PROJECT;

	return (
		<div>
			<div className="flex items-center gap-0.5">
				<button
					type="button"
					className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1 text-left text-[12px] font-medium transition-colors ${
						activeGroup ? "text-ink hover:bg-hover" : "text-ink-2 hover:bg-hover hover:text-ink"
					}`}
					title={group.cwd}
					aria-expanded={open}
					onClick={onToggle}
				>
					<ChevronRightIcon
						size={12}
						className={`shrink-0 text-ink-faint transition-transform ${open ? "rotate-90" : ""}`}
					/>
					{group.daily ? (
						<CoffeeIcon size={14} className="shrink-0 text-ink-dim" />
					) : (
						<ProjectsIcon size={14} className="shrink-0 text-ink-dim" />
					)}
					<span className="min-w-0 flex-1 truncate">{group.label}</span>
				</button>
				{counts && (
					<button
						type="button"
						className="shrink-0 rounded px-2 py-0.5 text-[11px] tabular-nums text-ink-faint transition-colors hover:bg-hover hover:text-ink"
						title={t("workbench.nav.projectsAll")}
						onClick={onOpenProject}
					>
						{group.count}
					</button>
				)}
			</div>
			{open && shown.length > 0 && (
				<ul className="mt-0.5 ml-3 space-y-0.5 border-l border-border pl-2">
					{shown.map((s) => (
						<SidebarSessionItem
							key={s.sessionId}
							session={s}
							active={s.sessionId === activeSessionId}
							live={liveOf(s.sessionId)}
							counts={counts}
							sessionMenu={sessionMenu}
						/>
					))}
					{counts && hasMore && (
						<li>
							<button
								type="button"
								className="w-full rounded-md px-2 py-1 text-left text-[11px] text-ink-dim transition-colors hover:bg-hover hover:text-ink"
								onClick={onOpenProject}
							>
								{t("workbench.nav.projectsAll")} ({group.sessions.length})
							</button>
						</li>
					)}
				</ul>
			)}
		</div>
	);
}

function buildProjectGroups(
	dailyDir: string | null,
	dailyLabel: string,
	projects: readonly { cwd: string; name: string; sessionCount: number }[],
	projectLabels: Map<string, string>,
	sessionsByCwd: Map<string, SessionMeta[]>,
): SidebarProjectGroupData[] {
	const list: SidebarProjectGroupData[] = [];
	if (dailyDir) {
		const dailySessions = sessionsByCwd.get(dailyDir) ?? [];
		if (dailySessions.length > 0) {
			list.push({
				cwd: dailyDir,
				label: dailyLabel,
				daily: true,
				sessions: dailySessions,
				count: dailySessions.length,
			});
		}
	}
	for (const p of projects) {
		list.push({
			cwd: p.cwd,
			label: projectLabels.get(p.cwd) ?? p.name,
			daily: false,
			sessions: sessionsByCwd.get(p.cwd) ?? [],
			count: p.sessionCount,
		});
	}
	return list;
}

function useSidebarSessionsData() {
	const t = useT();
	const allSessions = useProjectsStore((s) => s.allSessions);
	const addedProjects = useProjectsStore((s) => s.addedProjects);
	const loaded = useProjectsStore((s) => s.loaded);
	const load = useProjectsStore((s) => s.load);
	const activeIds = useTranscriptStore((s) =>
		Object.entries(s.bySession)
			.filter(([, e]) => e?.agentActive)
			.map(([id]) => id)
			.sort()
			.join("|"),
	);
	const askCounts = useAskCountsStore((s) => s.bySession);

	useEffect(() => {
		if (!loaded) void load();
	}, [loaded, load]);

	const projects = useMemo(
		() => deriveProjects({ allSessions, addedProjects }),
		[allSessions, addedProjects],
	);
	const projectLabels = useMemo(
		() => projectDisplayNames(projects, t("workbench.nav.rootProject")),
		[projects, t],
	);
	const activeSet = useMemo(() => new Set(activeIds ? activeIds.split("|") : []), [activeIds]);

	const { running, sessionsByCwd } = useMemo(() => {
		const valid = [...allSessions]
			.filter((m) => m.sessionFile)
			.sort((a, b) => (b.modifiedAt ?? b.createdAt) - (a.modifiedAt ?? a.createdAt));
		const split = groupRunningFirst(
			valid,
			(m) => activeSet.has(m.sessionId) || (askCounts[m.sessionId] ?? 0) > 0,
		);
		const map = new Map<string, SessionMeta[]>();
		for (const s of valid) {
			const list = map.get(s.cwd) ?? [];
			list.push(s);
			map.set(s.cwd, list);
		}
		return { running: split.running, sessionsByCwd: map };
	}, [allSessions, activeSet, askCounts]);

	const dailyDir = getDailyDirCached();
	const dailyLabel = t("projects.daily");
	const groups = useMemo(
		() => buildProjectGroups(dailyDir, dailyLabel, projects, projectLabels, sessionsByCwd),
		[dailyDir, dailyLabel, projects, projectLabels, sessionsByCwd],
	);
	const liveOf = (sessionId: string): "running" | "awaiting" | undefined =>
		(askCounts[sessionId] ?? 0) > 0 ? "awaiting" : activeSet.has(sessionId) ? "running" : undefined;

	return { running, groups, liveOf };
}

/**
 * 侧栏「项目与会话」：按项目树分层折叠，字体与上方主导航完全一致（13px sans），运行中会话置顶。
 * counts=false（V2）：不显示项目会话数、会话相对时间和项目底部重复的「全部 (n)」。
 */
export function SidebarSessions({
	counts = true,
	sessionMenu,
}: {
	counts?: boolean;
	sessionMenu?: SessionMenuBuilder;
}) {
	const t = useT();
	const selectProject = useProjectsStore((s) => s.select);
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const activeCwd = useSessionsStore((s) => s.cwd);
	const setView = useUiStore((s) => s.setView);
	const closeKnowledge = useKnowledgeStore((s) => s.close);
	const { running, groups, liveOf } = useSidebarSessionsData();
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const isGroupOpen = (cwd: string, index: number): boolean =>
		expanded[cwd] ?? (cwd === activeCwd || index < 2);

	return (
		<div className="workbench-nav-sessions" data-testid="sidebar-sessions">
			{running.length > 0 && (
				<div className="mb-2">
					<h3 className="workbench-nav-group">{t("projects.running")}</h3>
					<ul className="space-y-0.5">
						{running.map((s) => (
							<SidebarSessionItem
								key={s.sessionId}
								session={s}
								active={s.sessionId === activeSessionId}
								live={liveOf(s.sessionId)}
								counts={counts}
								sessionMenu={sessionMenu}
							/>
						))}
					</ul>
				</div>
			)}

			<div className="flex items-center justify-between pr-1">
				<h3 className="workbench-nav-group">{t("workbench.nav.projectsGroup")}</h3>
				<button
					type="button"
					className="rounded px-2 py-0.5 text-[11px] font-medium text-ink-dim transition-colors hover:bg-hover hover:text-ink"
					onClick={() => {
						closeKnowledge();
						setView("projects");
					}}
				>
					{t("workbench.nav.projectsAll")}
				</button>
			</div>

			{groups.length === 0 ? (
				<p className="px-2 py-2 text-[12px] leading-relaxed text-ink-faint">
					{t("workbench.nav.projectsEmpty")}
				</p>
			) : (
				<div className="space-y-1">
					{groups.map((group, index) => (
						<SidebarProjectGroup
							key={group.cwd}
							group={group}
							open={isGroupOpen(group.cwd, index)}
							activeGroup={group.cwd === activeCwd && !isDailyCwd(group.cwd)}
							activeSessionId={activeSessionId}
							liveOf={liveOf}
							counts={counts}
							sessionMenu={sessionMenu}
							onToggle={() =>
								setExpanded((prev) => ({ ...prev, [group.cwd]: !isGroupOpen(group.cwd, index) }))
							}
							onOpenProject={() => {
								selectProject(group.cwd);
								closeKnowledge();
								setView("projects");
							}}
						/>
					))}
				</div>
			)}
		</div>
	);
}
