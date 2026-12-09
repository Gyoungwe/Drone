import type { SessionMeta } from "@drone/shared";
import { Fragment, type MouseEvent, useMemo, useState } from "react";
import { useContextMenuStore } from "../../components/ui/ContextMenu";
import type { SidebarProjectGroupData } from "../../components/workbench/SidebarSessions";
import { useI18nStore, useT } from "../../i18n";
import { relativeTime } from "../../lib/relative-time";
import { deriveSessions, useProjectsStore } from "../../stores/projects";
import { StatusChip, V2Button } from "../primitives";
import { buildMoveMenu } from "../project-actions";
import { buildSidebarSessionMenu } from "../session-menu";
import { ProjectGoalsSection } from "./ProjectGoalsSection";
import {
	bucketCounts,
	bucketOf,
	SessionBucketNav,
	SessionTocList,
	SessionTocToggle,
	type TimeBucket,
} from "./ProjectSessionOutline";
import { countLive, filterSessions, type Live, type SessionFilter } from "./project-model";
import { enterSession } from "./project-space-actions";

type T = ReturnType<typeof useT>;

/** 会话菜单 = 侧栏会话菜单（打开 / 重命名 / 移动到项目… / 删除） */
function openSessionMenu(
	e: MouseEvent,
	session: SessionMeta,
	groups: readonly SidebarProjectGroupData[],
	t: T,
) {
	e.preventDefault();
	const { clientX: x, clientY: y } = e;
	const menu = useContextMenuStore.getState();
	menu.open(
		x,
		y,
		buildSidebarSessionMenu(session, t, () => menu.open(x, y, buildMoveMenu(session, groups))),
	);
}

function SessionRow(props: {
	session: SessionMeta;
	live: Live;
	tocOpen: boolean;
	onToggleToc: () => void;
	onMenu: (e: MouseEvent, session: SessionMeta) => void;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const { session, live } = props;
	const when = relativeTime(session.modifiedAt ?? session.createdAt, language);
	const tail = t("projects.messages", { count: session.messageCount ?? 0 });
	return (
		<li
			className="v2-proj-session"
			data-testid="v2-proj-session"
			onContextMenu={(e) => props.onMenu(e, session)}
		>
			<div className="v2-proj-session-main">
				<div className="v2-proj-session-title">
					{live === "running" && <span className="session-live-spin shrink-0" aria-hidden="true" />}
					{live === "awaiting" && <span className="session-live-dot shrink-0" aria-hidden="true" />}
					<span className="truncate">{session.name ?? t("projects.untitled")}</span>
					{live && (
						<StatusChip tone={live === "running" ? "working" : "warn"}>
							{t(live === "running" ? "workbench.v2Projects.running" : "workbench.v2Projects.awaiting")}
						</StatusChip>
					)}
				</div>
				<div className="v2-proj-mono">{`${when} · ${tail}`}</div>
			</div>
			<SessionTocToggle open={props.tocOpen} onToggle={props.onToggleToc} />
			<button
				type="button"
				className="v2-proj-more"
				aria-label={t("workbench.v2Projects.more")}
				title={t("workbench.v2Projects.more")}
				onClick={(e) => props.onMenu(e, session)}
			>
				···
			</button>
			<V2Button size="sm" disabled={!session.sessionFile} onClick={() => enterSession(session)}>
				{t("workbench.v2Projects.enter")}
			</V2Button>
		</li>
	);
}

function FilterBar(props: {
	filter: SessionFilter;
	counts: Record<SessionFilter, number>;
	onFilter: (f: SessionFilter) => void;
}) {
	const t = useT();
	const search = useProjectsStore((s) => s.search);
	const labels = { all: "filterAll", live: "filterLive", idle: "filterIdle" } as const;
	return (
		<div className="v2-proj-filterbar">
			<fieldset className="v2-bot-chips v2-proj-chips">
				<legend className="sr-only">{t("workbench.v2Projects.sessionsTitle")}</legend>
				{(Object.keys(labels) as SessionFilter[]).map((key) => (
					<button
						key={key}
						type="button"
						className={props.filter === key ? "is-active" : ""}
						aria-pressed={props.filter === key}
						onClick={() => props.onFilter(key)}
					>
						{t(`workbench.v2Projects.${labels[key]}`)}{" "}
						<span className="tabular-nums">{props.counts[key]}</span>
					</button>
				))}
			</fieldset>
			<input
				className="v2-bot-input v2-proj-search"
				type="search"
				value={search}
				placeholder={t("workbench.v2Projects.search")}
				aria-label={t("workbench.v2Projects.search")}
				onChange={(e) => useProjectsStore.getState().setSearch(e.target.value)}
			/>
		</div>
	);
}

/** 会话区：时间段目录导航 + 筛选（全部 / 进行·待回复 / 其余）+ 搜索（与旧项目页同一套 deriveSessions）+ 折叠；行内可展开对话目录 */
function SessionsSection(props: {
	group: SidebarProjectGroupData;
	groups: readonly SidebarProjectGroupData[];
	liveOf: (id: string) => Live;
}) {
	const t = useT();
	const { group, liveOf } = props;
	const [filter, setFilter] = useState<SessionFilter>("all");
	const [folded, setFolded] = useState(false);
	const allSessions = useProjectsStore((s) => s.allSessions);
	const search = useProjectsStore((s) => s.search);
	const matched = useMemo(
		() => deriveSessions({ allSessions, selectedCwd: group.cwd, search }),
		[allSessions, group.cwd, search],
	);
	const total = group.sessions.length;
	const live = countLive(group.sessions, liveOf);
	const [bucket, setBucket] = useState<TimeBucket | null>(null);
	const [tocOpen, setTocOpen] = useState<string | null>(null);
	const now = Date.now();
	const shown = filterSessions(matched, filter, liveOf).filter(
		(s) => bucket === null || bucketOf(s, liveOf(s.sessionId), now) === bucket,
	);
	const onMenu = (e: MouseEvent, session: SessionMeta) => openSessionMenu(e, session, props.groups, t);
	return (
		<section className="v2-proj-section" data-testid="v2-proj-sessions">
			<div className="v2-proj-section-head">
				<span>{t("workbench.v2Projects.sessionsTitle")}</span>
				<span className="v2-proj-head-tools">
					<span className="v2-proj-mono">
						{t("workbench.v2Projects.sessionsShown", { shown: shown.length, total })}
					</span>
					<button type="button" className="v2-proj-link" onClick={() => setFolded((v) => !v)}>
						{t(folded ? "workbench.v2Projects.unfold" : "workbench.v2Projects.fold")}
					</button>
				</span>
			</div>
			{folded ? (
				<p className="v2-proj-note">{t("workbench.v2Projects.folded", { total, live })}</p>
			) : (
				<>
					{total > 0 && (
						<SessionBucketNav
							counts={bucketCounts(group.sessions, liveOf, now)}
							active={bucket}
							onPick={setBucket}
						/>
					)}
					<FilterBar filter={filter} counts={{ all: total, live, idle: total - live }} onFilter={setFilter} />
					{shown.length ? (
						<ul className="v2-proj-list">
							{shown.map((s) => (
								<Fragment key={s.sessionId}>
									<SessionRow
										session={s}
										live={liveOf(s.sessionId)}
										tocOpen={tocOpen === s.sessionId}
										onToggleToc={() => setTocOpen(tocOpen === s.sessionId ? null : s.sessionId)}
										onMenu={onMenu}
									/>
									{tocOpen === s.sessionId && (
										<li className="v2-proj-session-toc">
											<SessionTocList session={s} />
										</li>
									)}
								</Fragment>
							))}
						</ul>
					) : (
						<p className="v2-proj-empty" data-testid="v2-proj-sessions-empty">
							{t(total ? "workbench.v2Projects.noMatches" : "workbench.v2Projects.noSessions")}
						</p>
					)}
				</>
			)}
		</section>
	);
}

/** 子页签「概览与会话」：顶部课题目标与具体事项清单 + 下方研究会话列表（交付产物仅在右侧辅助栏展示） */
export function ProjectOverviewTab(props: {
	group: SidebarProjectGroupData;
	groups: readonly SidebarProjectGroupData[];
	liveOf: (id: string) => Live;
}) {
	return (
		<>
			<ProjectGoalsSection group={props.group} />
			<SessionsSection group={props.group} groups={props.groups} liveOf={props.liveOf} />
		</>
	);
}
