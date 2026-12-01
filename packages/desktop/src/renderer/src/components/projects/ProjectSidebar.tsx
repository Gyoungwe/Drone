import { useMemo, useState } from "react";
import { useT } from "../../i18n";
import { getDailyDirCached } from "../../lib/daily";
import { deriveProjects, useProjectsStore } from "../../stores/projects";
import { CloseIcon, CoffeeIcon, PlusIcon } from "../icons";
import { Tooltip } from "../ui/Tooltip";

/** 项目列表侧栏（#9 重做）：统一黑白灰卡片层级，展示项目名称、路径摘要与会话计数 */
export function ProjectSidebar() {
	const t = useT();
	const allSessions = useProjectsStore((s) => s.allSessions);
	const addedProjects = useProjectsStore((s) => s.addedProjects);
	const projects = useMemo(
		() => deriveProjects({ allSessions, addedProjects }),
		[allSessions, addedProjects],
	);
	const selectedCwd = useProjectsStore((s) => s.selectedCwd);
	const select = useProjectsStore((s) => s.select);
	const addProject = useProjectsStore((s) => s.addProject);
	const deleteProject = useProjectsStore((s) => s.deleteProject);
	const dailyDir = getDailyDirCached();
	const dailyCount = useMemo(
		() => (dailyDir ? allSessions.filter((s) => s.cwd === dailyDir).length : 0),
		[allSessions, dailyDir],
	);

	return (
		<aside className="project-sidebar flex w-64 shrink-0 flex-col border-r border-border bg-canvas">
			<div className="flex items-center justify-between border-b border-border px-4 py-3">
				<div className="flex items-center gap-2">
					<span className="text-[13px] font-semibold text-ink">{t("projects.title")}</span>
					<span className="rounded-full bg-hover px-2 py-0.5 text-[11px] tabular-nums text-ink-dim">
						{projects.length}
					</span>
				</div>
				<Tooltip label={t("projects.addProject")}>
					<button
						type="button"
						className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-3 py-1 text-[12px] font-medium text-ink transition-colors hover:bg-hover"
						onClick={() => void addProject()}
						aria-label={t("projects.addProject")}
					>
						<PlusIcon size={13} />
						<span>{t("projects.addProject")}</span>
					</button>
				</Tooltip>
			</div>

			<div className="min-h-0 flex-1 scroll-fade overflow-y-auto px-3 py-3">
				{dailyDir && (
					<DailyItem
						isActive={selectedCwd === dailyDir}
						count={dailyCount}
						onSelect={() => select(dailyDir)}
					/>
				)}
				<div className="mt-3 mb-2 flex items-center justify-between px-2 text-[11px] font-medium text-ink-faint">
					<span>{t("projects.sectionProjects")}</span>
				</div>
				{projects.length === 0 && (
					<p className="px-2 py-6 text-center text-[12px] text-ink-faint">{t("projects.noProjects")}</p>
				)}
				<div className="space-y-1">
					{projects.map((project) => (
						<ProjectItem
							key={project.cwd}
							project={project}
							isActive={project.cwd === selectedCwd}
							onSelect={() => select(project.cwd)}
							onDelete={() => void deleteProject(project.cwd)}
						/>
					))}
				</div>
			</div>
		</aside>
	);
}

function DailyItem({
	isActive,
	count,
	onSelect,
}: {
	isActive: boolean;
	count: number;
	onSelect: () => void;
}) {
	const t = useT();
	return (
		<button
			type="button"
			className={`flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left transition-colors ${
				isActive
					? "border border-border bg-surface text-ink shadow-soft"
					: "border border-transparent text-ink-2 hover:bg-hover hover:text-ink"
			}`}
			onClick={onSelect}
		>
			<span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border-strong bg-canvas text-ink">
				<CoffeeIcon size={12} />
			</span>
			<span className="min-w-0 flex-1 truncate text-[13px] font-medium">{t("projects.daily")}</span>
			{count > 0 && (
				<span className="shrink-0 rounded-md bg-hover px-2 py-0.5 text-[11px] tabular-nums text-ink-dim">
					{count}
				</span>
			)}
		</button>
	);
}

function ProjectItem({
	project,
	isActive,
	onSelect,
	onDelete,
}: {
	project: { cwd: string; name: string; sessionCount: number };
	isActive: boolean;
	onSelect: () => void;
	onDelete: () => void;
}) {
	const t = useT();
	const [confirming, setConfirming] = useState(false);

	return (
		<div className="group relative">
			<button
				type="button"
				className={`flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left transition-colors ${
					isActive
						? "border border-border bg-surface text-ink shadow-soft"
						: "border border-transparent text-ink-2 hover:bg-hover hover:text-ink"
				}`}
				title={project.cwd}
				onClick={onSelect}
			>
				<span
					className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold text-on-ink ${
						isActive ? "bg-ink" : "bg-ink-faint"
					}`}
				>
					{(project.name[0] ?? "P").toUpperCase()}
				</span>
				<span className="min-w-0 flex-1">
					<span className="block truncate text-[13px] font-medium leading-5">{project.name}</span>
					<span className="block truncate font-mono text-[11px] leading-4 text-ink-faint">{project.cwd}</span>
				</span>
				<span className="shrink-0 rounded-md bg-hover px-2 py-0.5 text-[11px] tabular-nums text-ink-dim group-hover:invisible">
					{project.sessionCount}
				</span>
			</button>
			<button
				type="button"
				className={`invisible absolute right-2 top-1/2 -translate-y-1/2 rounded-md px-2 py-0.5 text-[11px] transition-colors group-hover:visible ${
					confirming ? "bg-err-bg text-err" : "text-ink-faint hover:bg-hover hover:text-ink"
				}`}
				onMouseLeave={() => setConfirming(false)}
				onBlur={() => setConfirming(false)}
				onClick={() => {
					if (confirming) {
						onDelete();
					} else {
						setConfirming(true);
					}
				}}
			>
				{confirming ? t("projects.confirmDeleteProject") : <CloseIcon size={12} />}
			</button>
		</div>
	);
}
