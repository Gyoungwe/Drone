import { useMemo } from "react";
import { useT } from "../../i18n";
import { isDailyCwd } from "../../lib/daily";
import { deriveProjects, useProjectsStore } from "../../stores/projects";
import { CloseIcon, SearchIcon } from "../icons";

/** 顶部搜索栏（#10）：支持「优先当前 / 全部项目」切换，自动回退全局并分组展示结果 */
export function SearchBar() {
	const t = useT();
	const search = useProjectsStore((s) => s.search);
	const setSearch = useProjectsStore((s) => s.setSearch);
	const searchScope = useProjectsStore((s) => s.searchScope);
	const setSearchScope = useProjectsStore((s) => s.setSearchScope);
	const selectedCwd = useProjectsStore((s) => s.selectedCwd);
	const allSessions = useProjectsStore((s) => s.allSessions);
	const addedProjects = useProjectsStore((s) => s.addedProjects);
	const projects = useMemo(
		() => deriveProjects({ allSessions, addedProjects }),
		[allSessions, addedProjects],
	);
	const project = projects.find((p) => p.cwd === selectedCwd);
	const spaceName = isDailyCwd(selectedCwd) ? t("projects.daily") : (project?.name ?? "");

	return (
		<div className="project-search flex flex-wrap items-center gap-2">
			<div className="relative min-w-[220px] flex-1">
				<SearchIcon className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-faint" />
				<input
					className="w-full rounded-xl border border-border bg-surface py-2 pl-9 pr-8 text-[13px] text-ink outline-none transition-colors placeholder:text-ink-faint focus:border-border-strong"
					placeholder={
						searchScope === "all" ? t("projects.searchAll") : t("projects.search", { project: spaceName })
					}
					value={search}
					onChange={(e) => setSearch(e.target.value)}
				/>
				{search && (
					<button
						type="button"
						className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-ink-faint hover:bg-hover hover:text-ink"
						onClick={() => setSearch("")}
						aria-label={t("projects.clearSearch")}
					>
						<CloseIcon size={12} />
					</button>
				)}
			</div>
			<div
				className="inline-flex shrink-0 rounded-xl border border-border bg-surface p-0.5 text-[12px]"
				role="tablist"
				aria-label={t("projects.searchScopeLabel")}
			>
				<button
					type="button"
					role="tab"
					aria-selected={searchScope === "currentFirst"}
					className={`rounded-lg px-3 py-1 font-medium transition-colors ${
						searchScope === "currentFirst" ? "bg-ink text-on-ink" : "text-ink-dim hover:text-ink"
					}`}
					onClick={() => setSearchScope("currentFirst")}
				>
					{t("projects.scopeCurrentFirst")}
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={searchScope === "all"}
					className={`rounded-lg px-3 py-1 font-medium transition-colors ${
						searchScope === "all" ? "bg-ink text-on-ink" : "text-ink-dim hover:text-ink"
					}`}
					onClick={() => setSearchScope("all")}
				>
					{t("projects.scopeAll")}
				</button>
			</div>
		</div>
	);
}
