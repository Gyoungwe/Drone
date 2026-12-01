import { groupRunningFirst, type SessionMeta } from "@drone/shared";
import { useMemo } from "react";
import { useT } from "../../i18n";
import { isDailyCwd } from "../../lib/daily";
import { useAskCountsStore } from "../../stores/ask-counts";
import { deriveProjects, deriveSearchResults, useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { CoffeeIcon, PlusIcon } from "../icons";
import { groupByDate } from "./date-groups";
import { SearchBar } from "./SearchBar";
import { SessionRow } from "./SessionRow";

const GROUP_LABELS = {
	today: "projects.today",
	yesterday: "projects.yesterday",
	earlier: "projects.earlier",
} as const;

type LiveState = "running" | "awaiting" | undefined;

function ProjectHeaderCard({
	daily,
	projectTitle,
	selectedCwd,
	totalCount,
	onNewSession,
}: {
	daily: boolean;
	projectTitle: string;
	selectedCwd: string;
	totalCount: number;
	onNewSession: () => void;
}) {
	const t = useT();
	return (
		<div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-border bg-surface px-5 py-4 shadow-soft">
			<div className="flex min-w-0 items-center gap-3">
				{daily ? (
					<span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border-strong bg-canvas text-ink">
						<CoffeeIcon size={18} />
					</span>
				) : (
					<span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-ink text-[15px] font-semibold text-on-ink">
						{(projectTitle[0] ?? "P").toUpperCase()}
					</span>
				)}
				<div className="min-w-0">
					<div className="flex items-center gap-2">
						<h2 className="truncate text-[16px] font-semibold text-ink">{projectTitle}</h2>
						<span className="rounded-full bg-hover px-2 py-0.5 text-[11px] tabular-nums text-ink-dim">
							{t("projects.sessionCount", { count: totalCount })}
						</span>
					</div>
					{!daily && <p className="mt-0.5 truncate font-mono text-[12px] text-ink-dim">{selectedCwd}</p>}
				</div>
			</div>
			<button
				type="button"
				className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-ink px-4 py-2 text-[13px] font-medium text-on-ink transition-opacity hover:opacity-90"
				onClick={onNewSession}
			>
				<PlusIcon size={14} />
				{t("projects.newSession")}
			</button>
		</div>
	);
}

function SearchResultsList({
	title,
	emptyText,
	hint,
	sessions,
	showDir,
	liveOf,
}: {
	title: string;
	emptyText: string;
	hint?: string;
	sessions: SessionMeta[];
	showDir?: boolean;
	liveOf: (sessionId: string) => LiveState;
}) {
	return (
		<section>
			<div className="mb-2 flex items-center justify-between">
				<h3 className="text-[12px] font-semibold text-ink-dim">{title}</h3>
				{hint && <span className="text-[11px] text-warn">{hint}</span>}
			</div>
			{sessions.length === 0 ? (
				<div className="rounded-xl border border-border bg-surface px-4 py-6 text-center text-[13px] text-ink-faint">
					{emptyText}
				</div>
			) : (
				<ul className="divide-y divide-border rounded-xl border border-border bg-surface p-2">
					{sessions.map((session) => (
						<SessionRow
							key={session.sessionId}
							session={session}
							showDir={showDir}
							live={liveOf(session.sessionId)}
						/>
					))}
				</ul>
			)}
		</section>
	);
}

function SessionDateGroups({
	currentCount,
	running,
	groups,
	liveOf,
}: {
	currentCount: number;
	running: SessionMeta[];
	groups: ReturnType<typeof groupByDate>;
	liveOf: (sessionId: string) => LiveState;
}) {
	const t = useT();
	return (
		<>
			{currentCount === 0 && (
				<div className="rounded-2xl border border-dashed border-border bg-surface/60 py-14 text-center text-[13px] text-ink-faint">
					{t("projects.noSessions")}
				</div>
			)}
			{running.length > 0 && (
				<section data-testid="sessions-running">
					<h3 className="mb-2 text-[12px] font-semibold text-ink-dim">{t("projects.running")}</h3>
					<ul className="divide-y divide-border rounded-xl border border-border bg-surface p-2">
						{running.map((session) => (
							<SessionRow key={session.sessionId} session={session} live={liveOf(session.sessionId)} />
						))}
					</ul>
				</section>
			)}
			{groups.map((group) => (
				<section key={group.key}>
					<h3 className="mb-2 text-[12px] font-semibold text-ink-dim">{t(GROUP_LABELS[group.key])}</h3>
					<ul className="divide-y divide-border rounded-xl border border-border bg-surface p-2">
						{group.sessions.map((session) => (
							<SessionRow key={session.sessionId} session={session} />
						))}
					</ul>
				</section>
			))}
		</>
	);
}

function useSessionPanelState() {
	const t = useT();
	const selectedCwd = useProjectsStore((s) => s.selectedCwd);
	const search = useProjectsStore((s) => s.search);
	const searchScope = useProjectsStore((s) => s.searchScope);
	const allSessions = useProjectsStore((s) => s.allSessions);
	const addedProjects = useProjectsStore((s) => s.addedProjects);
	const projects = useMemo(
		() => deriveProjects({ allSessions, addedProjects }),
		[allSessions, addedProjects],
	);
	const { current, global, usedGlobalFallback } = useMemo(
		() => deriveSearchResults({ allSessions, selectedCwd, search, searchScope }),
		[allSessions, selectedCwd, search, searchScope],
	);
	const activeIds = useTranscriptStore((s) =>
		Object.entries(s.bySession)
			.filter(([, e]) => e?.agentActive)
			.map(([id]) => id)
			.sort()
			.join("|"),
	);
	const askCounts = useAskCountsStore((s) => s.bySession);
	const activeSet = useMemo(() => new Set(activeIds ? activeIds.split("|") : []), [activeIds]);
	const { running, rest } = useMemo(
		() => groupRunningFirst(current, (m) => activeSet.has(m.sessionId) || (askCounts[m.sessionId] ?? 0) > 0),
		[current, activeSet, askCounts],
	);
	const groups = groupByDate(rest);
	const daily = isDailyCwd(selectedCwd);
	const projectTitle = daily
		? t("projects.daily")
		: (projects.find((p) => p.cwd === selectedCwd)?.name ?? t("projects.title"));
	const totalCurrentCount = useMemo(
		() => (selectedCwd ? allSessions.filter((s) => s.cwd === selectedCwd).length : 0),
		[allSessions, selectedCwd],
	);
	const liveOf = (sessionId: string): LiveState =>
		(askCounts[sessionId] ?? 0) > 0 ? "awaiting" : activeSet.has(sessionId) ? "running" : undefined;

	return {
		selectedCwd,
		isSearching: search.trim().length > 0,
		daily,
		projectTitle,
		totalCurrentCount,
		current,
		global,
		usedGlobalFallback,
		running,
		groups,
		liveOf,
	};
}

/** 右侧会话面板（#8 #10 重做）：居中可读宽度消除全屏空旷感；项目头卡 + 分组卡片列表 + 当前/全局双组搜索结果 */
export function SessionPanel() {
	const t = useT();
	const createDraftSession = useSessionsStore((s) => s.createDraftSession);
	const setView = useUiStore((s) => s.setView);
	const {
		selectedCwd,
		isSearching,
		daily,
		projectTitle,
		totalCurrentCount,
		current,
		global,
		usedGlobalFallback,
		running,
		groups,
		liveOf,
	} = useSessionPanelState();

	return (
		<div className="project-sessions flex min-w-0 flex-1 flex-col bg-surface/40">
			<div className="min-h-0 flex-1 scroll-fade overflow-y-auto px-6 py-6">
				<div className="mx-auto flex w-full max-w-4xl flex-col gap-5">
					<SearchBar />
					{selectedCwd && (
						<ProjectHeaderCard
							daily={daily}
							projectTitle={projectTitle}
							selectedCwd={selectedCwd}
							totalCount={totalCurrentCount}
							onNewSession={() => {
								createDraftSession(selectedCwd);
								setView("chat");
							}}
						/>
					)}
					{isSearching ? (
						<div className="flex flex-col gap-5" data-testid="project-search-results">
							<SearchResultsList
								title={t("projects.resultsCurrent", { project: projectTitle, count: current.length })}
								emptyText={t("projects.noCurrentMatches")}
								hint={usedGlobalFallback ? t("projects.resultsFallbackHint") : undefined}
								sessions={current}
								liveOf={liveOf}
							/>
							<SearchResultsList
								title={t("projects.resultsGlobal", { count: global.length })}
								emptyText={t("projects.noGlobalMatches")}
								sessions={global}
								showDir
								liveOf={liveOf}
							/>
						</div>
					) : (
						<SessionDateGroups
							currentCount={current.length}
							running={running}
							groups={groups}
							liveOf={liveOf}
						/>
					)}
				</div>
			</div>
		</div>
	);
}
