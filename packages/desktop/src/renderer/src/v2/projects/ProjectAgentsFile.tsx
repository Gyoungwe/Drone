import { useT } from "../../i18n";
import { fileActionIn } from "./project-space-actions";
import { AGENTS_FILE, type AgentsFileState } from "./use-project-files";

function Body({ state }: { state: AgentsFileState }) {
	const t = useT();
	if (state.status === "ok")
		return (
			<>
				<pre className="v2-proj-agents" data-testid="v2-proj-agents-text">
					{state.text}
				</pre>
				{state.truncated && <p className="v2-proj-note">{t("workbench.v2Projects.agentsTruncated")}</p>}
			</>
		);
	if (state.status === "error")
		return (
			<p className="v2-proj-error" role="alert">
				{t("workbench.v2Projects.loadFailed")}：{state.error}
			</p>
		);
	const key = {
		loading: "agentsLoading",
		trustUnknown: "agentsTrustUnknown",
		untrusted: "agentsUntrusted",
		missing: "agentsMissing",
	} as const;
	return (
		<p className="v2-proj-empty" data-testid={`v2-proj-agents-${state.status}`}>
			{t(`workbench.v2Projects.${key[state.status]}`)}
		</p>
	);
}

/**
 * 课题研究口径 = 项目根目录的 AGENTS.md（负责人定，每次会话都会读进上下文）。
 * 宿主没有写项目文件的接口 → 只读显示 + 「在访达中打开」「用默认编辑器打开」；未信任的项目不读也不写。
 */
export function ProjectAgentsFile({ cwd, state }: { cwd: string; state: AgentsFileState }) {
	const t = useT();
	const readable = state.status === "ok" || state.status === "missing";
	return (
		<section className="v2-proj-section" data-testid="v2-proj-agents">
			<div className="v2-proj-section-head">
				<span>{t("workbench.v2Projects.agentsTitle")}</span>
				<span className="v2-proj-mono">{t("workbench.v2Projects.agentsHint")}</span>
			</div>
			<Body state={state} />
			{readable && (
				<div className="v2-proj-actions">
					<span className="v2-proj-note">{t("workbench.v2Projects.agentsReadOnly")}</span>
					<button type="button" className="v2-bot-btn" onClick={() => fileActionIn(cwd, "reveal")}>
						{t("workbench.v2Projects.reveal")}
					</button>
					<button
						type="button"
						className="v2-bot-btn"
						disabled={state.status !== "ok"}
						onClick={() => fileActionIn(cwd, "openDefault", AGENTS_FILE)}
					>
						{t("workbench.v2Projects.openEditor")}
					</button>
				</div>
			)}
		</section>
	);
}
