import type { ComputeHost } from "@drone/shared";
import { useEffect, useState } from "react";
import { PlusIcon } from "../../components/icons";
import type { SidebarProjectGroupData } from "../../components/workbench/SidebarSessions";
import { useT } from "../../i18n";
import { selectHosts, useComputeStore } from "../../stores/compute";
import { useProjectsStore } from "../../stores/projects";
import { Select, StatusChip, UnderlineTabs, V2Button } from "../primitives";
import { startTaskIn } from "../project-actions";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import "../settings/settings.css";
import "../bots/bots.css";
import "./projects.css";
import "./project-sections.css";
import { CreateProjectModal } from "./CreateProjectModal";
import { ProjectConfigTab } from "./ProjectConfigTab";
import { ProjectKnowledgeTab } from "./ProjectKnowledgeTab";
import { ProjectOverviewTab } from "./ProjectOverviewTab";
import { ProjectRail } from "./ProjectRail";
import { ProjectSidePane } from "./ProjectSidePane";
import { type ProjectTab, projectScheduleCount, workspaceRoot } from "./project-model";
import { createProject, failToast, type NewProjectInput } from "./project-space-actions";
import { useAgentsFile, useProjectTrustState } from "./use-project-files";
import { migrateLocalProjectMeta, useProjectMeta } from "./use-project-meta";
import { useProjectBots, useProjectDeliveries, useProjectMemory, useProjectsView } from "./use-projects-view";

type T = ReturnType<typeof useT>;

const hostName = (hosts: ComputeHost[], id: string | undefined, t: T) => {
	const host = id ? hosts.find((h) => h.id === id) : undefined;
	if (!host) return t("workbench.v2Projects.noHost");
	return host.kind === "local" ? t("workbench.v2Projects.thisMachine") : host.displayName;
};

function Head({
	group,
	host,
	archived,
}: {
	group: SidebarProjectGroupData;
	host: string;
	archived: boolean;
}) {
	const t = useT();
	const meta = useProjectMeta(group.cwd);
	return (
		<header className="v2-proj-head">
			<div className="min-w-0 flex-1">
				<div className="v2-proj-title">
					<h1 title={group.label}>{group.label}</h1>
					{meta.stage && <StatusChip tone="ok">{meta.stage}</StatusChip>}
					{archived && <StatusChip tone="idle">{t("workbench.v2Projects.archivedChip")}</StatusChip>}
				</div>
				<p className={meta.description ? "v2-proj-desc" : "v2-proj-desc is-faint"}>
					{meta.description ?? t("workbench.v2Projects.noDesc")}
				</p>
				<div className="v2-proj-mono v2-proj-path">
					<span className="truncate" title={group.cwd}>
						{group.cwd}
					</span>
					<span>·</span>
					<span>{t("workbench.v2Projects.defaultHost", { host })}</span>
				</div>
			</div>
			<button type="button" className="v2-proj-primary" onClick={() => startTaskIn(group.cwd)}>
				<PlusIcon size={12} />
				{t("workbench.v2Projects.newSession")}
			</button>
		</header>
	);
}

interface Kpi {
	tab: ProjectTab;
	label: string;
	value: string;
	sub: string;
}

function KpiStrip({ items, onTab }: { items: Kpi[]; onTab: (tab: ProjectTab) => void }) {
	return (
		<div className="v2-proj-kpis" data-testid="v2-proj-kpis">
			{items.map((k) => (
				<button key={k.label} type="button" className="v2-proj-kpi" onClick={() => onTab(k.tab)}>
					<span className="v2-proj-kpi-label">{k.label}</span>
					<span className="v2-proj-kpi-value">{k.value}</span>
					<span className="v2-proj-kpi-sub">{k.sub}</span>
				</button>
			))}
		</div>
	);
}

function buildKpis(
	t: T,
	d: {
		group: SidebarProjectGroupData;
		deliveries: number;
		memory: number | null;
		schedules: number;
		host: string;
	},
): Kpi[] {
	return [
		{
			tab: "overview",
			label: t("workbench.v2Projects.kpiSessions"),
			value: String(d.group.sessions.length),
			sub: t("workbench.v2Projects.kpiDeliveries", { count: d.deliveries }),
		},
		{
			tab: "knowledge",
			label: t("workbench.v2Projects.kpiKnowledge"),
			value: "—",
			sub: t("workbench.v2Projects.kpiKnowledgeSub"),
		},
		{
			tab: "knowledge",
			label: t("workbench.v2Projects.kpiMemory"),
			value: d.memory === null ? "—" : String(d.memory),
			sub: d.group.daily ? t("workbench.v2Projects.kpiMemoryDaily") : t("workbench.v2Projects.kpiMemorySub"),
		},
		{ tab: "config", label: t("workbench.v2Projects.kpiSchedule"), value: String(d.schedules), sub: d.host },
	];
}

const TABS = [
	["overview", "tabOverview"],
	["knowledge", "tabKnowledge"],
	["config", "tabConfig"],
] as const;

function Tabs({ tab, onTab }: { tab: ProjectTab; onTab: (tab: ProjectTab) => void }) {
	const t = useT();
	return (
		<UnderlineTabs
			className="v2-proj-tabs"
			ariaLabel={t("workbench.v2Projects.title")}
			value={tab}
			tabs={TABS.map(([key, label]) => ({
				id: key,
				label: t(`workbench.v2Projects.${label}`),
			}))}
			onChange={onTab}
		/>
	);
}

/** 右栏项目中心：抬头 → 4 项细线摘要 → 3 个子页签 */
function ProjectHub(props: {
	group: SidebarProjectGroupData;
	groups: readonly SidebarProjectGroupData[];
	liveOf: ReturnType<typeof useProjectsView>["liveOf"];
	hosts: ComputeHost[];
	archived: boolean;
}) {
	const t = useT();
	const { group } = props;
	const [tab, setTab] = useState<ProjectTab>("overview");
	const meta = useProjectMeta(group.cwd);
	const memory = useProjectMemory(group.cwd);
	const bots = useProjectBots(group.cwd);
	const trust = useProjectTrustState(group.cwd, group.daily);
	const agents = useAgentsFile(group.daily ? null : group.cwd, trust.state?.trusted);
	const deliveries = useProjectDeliveries(group.sessions.map((s) => s.sessionId));
	const project = memory.entries?.projectAvailable ? memory.entries.project : null;
	const host = hostName(props.hosts, meta.defaultHost, t);
	const schedules = projectScheduleCount(
		bots.filter((r) => !r.cwd).map((r) => r.bot),
		group.cwd,
		group.daily,
	);
	const kpis = buildKpis(t, {
		group,
		deliveries: deliveries.length,
		memory: project && !group.daily ? project.length : null,
		schedules,
		host,
	});
	return (
		<div className="v2-proj-col">
			<Head group={group} host={host} archived={props.archived} />
			<KpiStrip items={kpis} onTab={setTab} />
			<Tabs tab={tab} onTab={setTab} />
			{tab === "overview" && <ProjectOverviewTab group={group} groups={props.groups} liveOf={props.liveOf} />}
			{tab === "knowledge" && <ProjectKnowledgeTab group={group} memory={memory} />}
			{tab === "config" && (
				<ProjectConfigTab
					group={group}
					hosts={props.hosts}
					bots={bots}
					trust={trust}
					agents={agents}
					archived={props.archived}
				/>
			)}
		</div>
	);
}

function LoadError({ error, t }: { error: string; t: T }) {
	return (
		<div className="v2-proj-error" role="alert" data-testid="v2-proj-load-error">
			{t("workbench.v2Projects.sessionsFailed", { detail: error })}{" "}
			<V2Button size="sm" onClick={() => void useProjectsStore.getState().reload()}>
				{t("workbench.v2Projects.retry")}
			</V2Button>
		</div>
	);
}

function useCreate(onDone: () => void) {
	const [busy, setBusy] = useState(false);
	const create = async (input: NewProjectInput) => {
		setBusy(true);
		try {
			if (await createProject(input)) onDone();
		} catch (error) {
			failToast(error);
		} finally {
			setBusy(false);
		}
	};
	return { busy, create };
}

const WIDE_SIDE_BREAKPOINT = 1280;
const WIDE_RAIL_BREAKPOINT = 1280;

function useIsCompactProjectRail(): boolean {
	const [compact, setCompact] = useState(
		() => typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth < WIDE_RAIL_BREAKPOINT,
	);
	useEffect(() => {
		if (typeof window === "undefined") return undefined;
		const onResize = () => setCompact(window.innerWidth > 0 && window.innerWidth < WIDE_RAIL_BREAKPOINT);
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);
	return compact;
}

/** 窄容器/非宽屏顶部紧凑课题切换器：折叠页内 ProjectRail，消除 4 栏并排 */
function CompactProjectSwitcher({
	all,
	selectedCwd,
	onSelect,
	onCreate,
}: {
	all: readonly SidebarProjectGroupData[];
	selectedCwd: string | null;
	onSelect: (cwd: string) => void;
	onCreate: () => void;
}) {
	const t = useT();
	if (all.length === 0) return null;
	const options = all.map((g) => ({
		value: g.cwd,
		label: `${g.label} (${g.sessions.length})`,
	}));
	return (
		<div className="v2-proj-switcher" data-testid="v2-proj-switcher">
			<Select
				size="sm"
				label={t("workbench.v2Projects.title")}
				value={selectedCwd ?? all[0]?.cwd ?? ""}
				options={options}
				onChange={onSelect}
				className="v2-proj-switcher-select"
			/>
			<V2Button
				size="xs"
				onClick={onCreate}
				aria-label={t("workbench.v2Sidebar.newProject")}
				data-testid="v2-proj-switcher-create"
			>
				<PlusIcon size={12} />
				{t("workbench.v2Sidebar.newProject")}
			</V2Button>
		</div>
	);
}

/**
 * V2 项目空间（负责人 ProjectsView 原型，接真实数据）：左栏 = 课题目录（Bot 页同一左栏模板），
 * 中栏 = 适度放宽的项目中心，宽屏右栏 = 可收起的项目概览辅助栏（事项 / 交付 / 算力与 Vault）。
 */
export function ProjectsView() {
	const t = useT();
	const view = useProjectsView();
	const hosts = useComputeStore(selectHosts);
	const [creating, setCreating] = useState(false);
	const [sideOpen, setSideOpen] = useState(
		() =>
			typeof window === "undefined" || window.innerWidth === 0 || window.innerWidth >= WIDE_SIDE_BREAKPOINT,
	);
	const compactRail = useIsCompactProjectRail();
	const { busy, create } = useCreate(() => setCreating(false));
	// T742 时期存在本机的课题元数据：打开项目空间时一次性迁到后端（每次运行只迁一次，失败的留到下次）
	useEffect(() => void migrateLocalProjectMeta(), []);
	const { selected, all, rail } = view;
	const total = all.reduce((sum, g) => sum + g.sessions.length, 0);
	return (
		<WorkbenchShell
			side={selected ? <ProjectSidePane key={selected.cwd} group={selected} hosts={hosts} /> : undefined}
			sideHeader={<span className="v2-side-pane-title">{t("workbench.v2Projects.sideTitle")}</span>}
			sideLabel={t("workbench.v2Projects.sideTitle")}
			sideOpen={sideOpen}
			onSideOpenChange={setSideOpen}
		>
			<div
				className={`v2-bot-view v2-proj${compactRail ? " is-compact-rail" : ""}`}
				data-testid="v2-projects"
				data-rail-mode={compactRail ? "compact" : "expanded"}
			>
				<ProjectRail
					rail={rail}
					selectedCwd={selected?.cwd ?? null}
					root={workspaceRoot(rail.active.map((g) => g.cwd))}
					total={total}
					onSelect={(cwd) => useProjectsStore.getState().select(cwd)}
					onCreate={() => setCreating(true)}
				/>
				<main className="v2-bot-main">
					<CompactProjectSwitcher
						all={all}
						selectedCwd={selected?.cwd ?? null}
						onSelect={(cwd) => useProjectsStore.getState().select(cwd)}
						onCreate={() => setCreating(true)}
					/>
					{view.loadError && <LoadError error={view.loadError} t={t} />}
					{selected ? (
						<ProjectHub
							key={selected.cwd}
							group={selected}
							groups={all}
							liveOf={view.liveOf}
							hosts={hosts}
							archived={selected.cwd in view.archived}
						/>
					) : (
						!view.loadError && (
							<p className="v2-proj-empty">
								{t(view.loaded ? "workbench.v2Projects.emptyActive" : "workbench.v2Projects.loading")}
							</p>
						)
					)}
				</main>
				{creating && (
					<CreateProjectModal
						hosts={hosts}
						busy={busy}
						onClose={() => setCreating(false)}
						onCreate={(i) => void create(i)}
					/>
				)}
			</div>
		</WorkbenchShell>
	);
}
