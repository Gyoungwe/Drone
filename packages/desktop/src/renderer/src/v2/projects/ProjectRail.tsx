import { CoffeeIcon, PlusIcon, ProjectsIcon } from "../../components/icons";
import type { SidebarProjectGroupData } from "../../components/workbench/SidebarSessions";
import { useT } from "../../i18n";
import { V2Button } from "../primitives";
import { ResizableRail } from "../shell/ResizableRail";
import type { ProjectRailGroups } from "./project-model";
import { useProjectMeta } from "./use-project-meta";

function RailItem({
	group,
	active,
	onSelect,
}: {
	group: SidebarProjectGroupData;
	active: boolean;
	onSelect: () => void;
}) {
	const meta = useProjectMeta(group.cwd);
	const Icon = group.daily ? CoffeeIcon : ProjectsIcon;
	return (
		<button
			type="button"
			className={`v2-bot-item v2-proj-item${active ? " is-active" : ""}`}
			aria-current={active ? "page" : undefined}
			onClick={onSelect}
			title={group.cwd}
			data-testid="v2-proj-item"
		>
			<span className="v2-bot-item-text">
				<span className="v2-proj-item-name">
					<Icon size={13} className="shrink-0 text-ink-dim" />
					<span className="truncate">{group.label}</span>
					<span className="v2-proj-mono">{group.sessions.length}</span>
				</span>
				{meta.stage && <span className="v2-proj-item-meta">{meta.stage}</span>}
			</span>
		</button>
	);
}

function RailGroup({
	label,
	groups,
	selectedCwd,
	onSelect,
	empty,
}: {
	label: string;
	groups: readonly SidebarProjectGroupData[];
	selectedCwd: string | null;
	onSelect: (cwd: string) => void;
	empty?: string;
}) {
	if (!groups.length && !empty) return null;
	return (
		<section className="v2-bot-group">
			<div className="v2-bot-group-label">
				<span>{label}</span>
				<span className="tabular-nums">{groups.length}</span>
			</div>
			{groups.length ? (
				groups.map((g) => (
					<RailItem key={g.cwd} group={g} active={g.cwd === selectedCwd} onSelect={() => onSelect(g.cwd)} />
				))
			) : (
				<p className="v2-bot-empty">{empty}</p>
			)}
		</section>
	);
}

/** 项目空间左栏（Bot 页同一左栏模板）：新建 / 进行中的课题 / 常驻空间 / 已归档；底部 = 工作区目录与总会话数 */
export function ProjectRail({
	rail,
	selectedCwd,
	root,
	total,
	onSelect,
	onCreate,
}: {
	rail: ProjectRailGroups;
	selectedCwd: string | null;
	root: string | null;
	total: number;
	onSelect: (cwd: string) => void;
	onCreate: () => void;
}) {
	const t = useT();
	return (
		<ResizableRail
			storageKey="drone.v2.rail.projects"
			defaultWidth={208}
			min={176}
			max={280}
			testId="v2-project-rail-resizer"
		>
			<nav className="v2-bot-rail v2-proj-rail" aria-label={t("workbench.v2Projects.title")}>
				<div className="v2-bot-rail-head">
					<div>
						<div className="v2-bot-rail-title">{t("workbench.v2Projects.title")}</div>
						<div className="v2-bot-rail-sub">{t("workbench.v2Projects.subtitle")}</div>
					</div>
					<V2Button size="xs" onClick={onCreate}>
						<PlusIcon size={12} />
						{t("workbench.v2Projects.newProject")}
					</V2Button>
				</div>
				<RailGroup
					label={t("workbench.v2Projects.activeGroup")}
					groups={rail.active}
					selectedCwd={selectedCwd}
					onSelect={onSelect}
					empty={t("workbench.v2Projects.emptyActive")}
				/>
				<RailGroup
					label={t("workbench.v2Projects.residentGroup")}
					groups={rail.resident}
					selectedCwd={selectedCwd}
					onSelect={onSelect}
				/>
				<RailGroup
					label={t("workbench.v2Projects.archivedGroup")}
					groups={rail.archived}
					selectedCwd={selectedCwd}
					onSelect={onSelect}
				/>
				<div className="v2-bot-rail-foot v2-proj-rail-foot tabular-nums">
					<span className="truncate" title={root ?? undefined}>
						{root ?? "—"}
					</span>
					<span>{t("workbench.v2Projects.sessionTotal", { count: total })}</span>
				</div>
			</nav>
		</ResizableRail>
	);
}
