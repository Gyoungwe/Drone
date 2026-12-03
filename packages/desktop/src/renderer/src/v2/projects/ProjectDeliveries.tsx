import type { SidebarProjectGroupData } from "../../components/workbench/SidebarSessions";
import { useT } from "../../i18n";
import { extOf, type ProjectDelivery } from "./project-model";
import { fileActionIn } from "./project-space-actions";

const LIMIT = 12;

/**
 * 近期交付产物：只汇总本次已加载进会话记录、属于这个项目的会话里的 deliver_files 交付（项目级历史汇总后端还没有），
 * 拿不到的如实写空状态。点「打开」= 系统默认应用打开（限定在项目目录内）。
 */
export function ProjectDeliveries({
	group,
	deliveries,
}: {
	group: SidebarProjectGroupData;
	deliveries: ProjectDelivery[];
}) {
	const t = useT();
	return (
		<section className="v2-proj-section" data-testid="v2-proj-deliveries">
			<div className="v2-proj-section-head">
				<span>{t("workbench.v2Projects.deliveriesTitle")}</span>
				<span className="v2-proj-mono">{t("workbench.v2Projects.deliveriesScope")}</span>
			</div>
			{deliveries.length ? (
				<ul className="v2-proj-list">
					{deliveries.slice(0, LIMIT).map((file) => (
						<li key={file.path} className="v2-proj-session">
							<div className="v2-proj-session-main">
								<div className="v2-proj-session-title">
									<span className="v2-proj-tag">{extOf(file.path)}</span>
									<span className="truncate">{file.title}</span>
								</div>
								<div className="v2-proj-mono truncate" title={file.path}>
									{file.description ? `${file.description} · ${file.path}` : file.path}
								</div>
							</div>
							<button
								type="button"
								className="v2-bot-btn"
								onClick={() => fileActionIn(group.cwd, "openDefault", file.path)}
							>
								{t("workbench.v2Projects.open")}
							</button>
						</li>
					))}
				</ul>
			) : (
				<p className="v2-proj-empty" data-testid="v2-proj-deliveries-empty">
					{t("workbench.v2Projects.noDeliveries")}
				</p>
			)}
		</section>
	);
}
