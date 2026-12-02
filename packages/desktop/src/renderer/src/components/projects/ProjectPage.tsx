import { useEffect } from "react";
import { useProjectsStore } from "../../stores/projects";
import { ProjectSidebar } from "./ProjectSidebar";
import { SessionPanel } from "./SessionPanel";

/** 项目管理页（#8 #9 #10）：左侧项目栏 + 右侧居中会话面板（含优先当前/全局分组搜索） */
export function ProjectPage() {
	const load = useProjectsStore((s) => s.load);

	useEffect(() => {
		void load();
	}, [load]);

	return (
		<div className="project-page flex h-full overflow-hidden bg-canvas">
			<ProjectSidebar />
			<SessionPanel />
		</div>
	);
}
