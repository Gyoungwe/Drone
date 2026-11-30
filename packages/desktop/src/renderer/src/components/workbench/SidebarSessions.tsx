import { groupRunningFirst } from "@drone/shared";
import { useEffect, useMemo } from "react";
import { useT } from "../../i18n";
import { useAskCountsStore } from "../../stores/ask-counts";
import { useKnowledgeStore } from "../../stores/knowledge";
import { deriveProjects, useProjectsStore } from "../../stores/projects";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { ProjectsIcon } from "../icons";
import { SessionRow } from "../projects/SessionRow";

const RECENT_LIMIT = 8;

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

/** 「最近」分组：进行中 / 等待输入的会话排在顶部。 */
function RecentSessions() {
	const t = useT();
	const allSessions = useProjectsStore((s) => s.allSessions);
	const activeIds = useTranscriptStore((s) =>
		Object.entries(s.bySession)
			.filter(([, e]) => e?.agentActive)
			.map(([id]) => id)
			.sort()
			.join("|"),
	);
	const askCounts = useAskCountsStore((s) => s.bySession);
	const { running, rest } = useMemo(() => {
		const active = new Set(activeIds ? activeIds.split("|") : []);
		const sorted = [...allSessions]
			.filter((m) => m.sessionFile)
			.sort((a, b) => (b.modifiedAt ?? b.createdAt) - (a.modifiedAt ?? a.createdAt));
		return groupRunningFirst(sorted, (m) => active.has(m.sessionId) || (askCounts[m.sessionId] ?? 0) > 0);
	}, [allSessions, activeIds, askCounts]);
	return (
		<>
			<h3 className="workbench-nav-group">{t("workbench.nav.recent")}</h3>
			<ul>
				{running.length > 0 || rest.length > 0 ? (
					<>
						{running.map((s) => (
							<SessionRow
								key={s.sessionId}
								session={s}
								showDir
								live={(askCounts[s.sessionId] ?? 0) > 0 ? "awaiting" : "running"}
							/>
						))}
						{rest.slice(0, RECENT_LIMIT).map((s) => (
							<SessionRow key={s.sessionId} session={s} showDir />
						))}
					</>
				) : (
					<li>
						<p className="px-2 py-2 text-[11px] leading-relaxed text-ink-faint">
							{t("workbench.nav.recentEmpty")}
						</p>
					</li>
				)}
			</ul>
		</>
	);
}

/** 侧栏「项目 / 最近」：数据来自真实历史会话；进行中 / 等待输入的会话排在最近分组顶部。 */
export function SidebarSessions() {
	const t = useT();
	const allSessions = useProjectsStore((s) => s.allSessions);
	const addedProjects = useProjectsStore((s) => s.addedProjects);
	const selectProject = useProjectsStore((s) => s.select);
	const setView = useUiStore((s) => s.setView);
	const closeKnowledge = useKnowledgeStore((s) => s.close);
	const loaded = useProjectsStore((s) => s.loaded);
	const load = useProjectsStore((s) => s.load);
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
	return (
		<div className="workbench-nav-sessions" data-testid="sidebar-sessions">
			<div className="flex items-center justify-between pr-2">
				<h3 className="workbench-nav-group">{t("workbench.nav.projectsGroup")}</h3>
				{/* The projects page is reached from its group header instead of a duplicate nav item. */}
				<button
					type="button"
					className="rounded px-2 text-[11px] text-ink-faint hover:bg-hover hover:text-ink"
					onClick={() => {
						closeKnowledge();
						setView("projects");
					}}
				>
					{t("workbench.nav.projectsAll")}
				</button>
			</div>
			<ul>
				{projects.length > 0 ? (
					projects.map((project) => (
						<li key={project.cwd}>
							<button
								type="button"
								className="workbench-nav-project"
								title={project.cwd}
								onClick={() => {
									selectProject(project.cwd);
									closeKnowledge();
									setView("projects");
								}}
							>
								<ProjectsIcon size={14} />
								<span className="min-w-0 flex-1 truncate">
									{projectLabels.get(project.cwd) ?? project.name}
								</span>
								<span className="workbench-nav-project-count">{project.sessionCount}</span>
							</button>
						</li>
					))
				) : (
					<li>
						<p className="px-2 py-2 text-[11px] leading-relaxed text-ink-faint">
							{t("workbench.nav.projectsEmpty")}
						</p>
					</li>
				)}
			</ul>
			<RecentSessions />
		</div>
	);
}
