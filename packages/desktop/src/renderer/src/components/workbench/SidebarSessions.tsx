import { groupRunningFirst, type SessionMeta } from "@drone/shared";
import { useEffect, useMemo } from "react";
import { useT } from "../../i18n";
import { getDailyDirCached } from "../../lib/daily";
import { useAskCountsStore } from "../../stores/ask-counts";
import { deriveProjects, useProjectsStore } from "../../stores/projects";
import { useTranscriptStore } from "../../stores/transcript";

/**
 * Sidebar labels: the folder name, "根目录" for "/", and `parent/name` when two projects share a name
 * (two "workspace" rows are otherwise indistinguishable).
 */
function projectDisplayNames(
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
			const parent = parts.length >= 2 ? parts.at(-2) : "";
			return [project.cwd, parent ? `${parent}/${name}` : name];
		}),
	);
}

export interface SidebarProjectGroupData {
	cwd: string;
	label: string;
	daily: boolean;
	sessions: SessionMeta[];
	count: number;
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
		const groupSessions = sessionsByCwd.get(p.cwd) ?? [];
		list.push({
			cwd: p.cwd,
			label: projectLabels.get(p.cwd) ?? p.name,
			daily: false,
			sessions: groupSessions,
			count: groupSessions.length,
		});
	}
	return list;
}

/** 侧栏项目与会话数据（V2 侧栏积木用）：运行中会话、按项目分组的会话、会话实时状态 */
export function useSidebarSessionsData() {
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
			.filter((m) => m.sessionFile && !m.archived && m.sessionKind !== "subagent")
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
