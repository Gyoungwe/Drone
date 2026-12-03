import type { SidebarProjectGroupData } from "../../components/workbench/SidebarSessions";
import { useT } from "../../i18n";
import { openKnowledgeFor } from "../knowledge/memory-target";
import type { ProjectMemoryState } from "./use-projects-view";

function MemoryBody({ group, memory }: { group: SidebarProjectGroupData; memory: ProjectMemoryState }) {
	const t = useT();
	if (memory.error)
		return (
			<p className="v2-proj-error" role="alert">
				{t("workbench.v2Projects.loadFailed")}：{memory.error}
			</p>
		);
	if (!memory.entries) return <p className="v2-proj-empty">{t("workbench.v2Projects.memoryLoading")}</p>;
	const project = memory.entries.projectAvailable ? memory.entries.project : null;
	if (!project || group.daily)
		return (
			<p className="v2-proj-empty" data-testid="v2-proj-memory-empty">
				{t("workbench.v2Projects.memoryDaily")}
			</p>
		);
	if (!project.length)
		return (
			<p className="v2-proj-empty" data-testid="v2-proj-memory-empty">
				{t("workbench.v2Projects.noMemory")}
			</p>
		);
	return (
		<ul className="v2-proj-list" data-testid="v2-proj-memory">
			{project.map((entry) => (
				<li key={`${entry.title}:${entry.description}`} className="v2-proj-memory">
					<div className="v2-proj-memory-title">{entry.title}</div>
					{entry.description && <div className="v2-proj-memory-desc">{entry.description}</div>}
				</li>
			))}
		</ul>
	);
}

/**
 * 子页签「资料与记忆」：资料 / Wiki 数量项目级汇总还没接 → 如实写「待接知识扩展」并给去知识库的入口；
 * 项目记忆接真实数据（`memoryEntries(cwd)` 的项目层），「打开记忆」「打开 Wiki 图谱」带着本项目与初始层跳过去。
 */
export function ProjectKnowledgeTab({
	group,
	memory,
}: {
	group: SidebarProjectGroupData;
	memory: ProjectMemoryState;
}) {
	const t = useT();
	return (
		<>
			<section className="v2-proj-section">
				<div className="v2-proj-section-head">
					<span>{t("workbench.v2Projects.docsTitle")}</span>
					<button
						type="button"
						className="v2-proj-link"
						onClick={() => openKnowledgeFor(group.cwd, "knowledge")}
					>
						{t("workbench.v2Projects.manageInKnowledge")}
					</button>
				</div>
				<p className="v2-proj-empty" data-testid="v2-proj-docs-pending">
					{t("workbench.v2Projects.docsPending")}
				</p>
			</section>
			<section className="v2-proj-section">
				<div className="v2-proj-section-head">
					<span>{t("workbench.v2Projects.memoryTitle")}</span>
					<span className="v2-proj-head-tools">
						<button
							type="button"
							className="v2-proj-link"
							onClick={() => openKnowledgeFor(group.cwd, "wiki")}
						>
							{t("workbench.v2Projects.openWiki")}
						</button>
						<button
							type="button"
							className="v2-proj-link"
							onClick={() => openKnowledgeFor(group.cwd, "memory")}
						>
							{t("workbench.v2Projects.openMemory")}
						</button>
					</span>
				</div>
				<MemoryBody group={group} memory={memory} />
			</section>
		</>
	);
}
