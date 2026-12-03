import { PROJECT_AGENTS_MAX_BYTES } from "@drone/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { failToast, fileActionIn, saveProjectAgents } from "./project-space-actions";
import { AGENTS_FILE, type AgentsFileState, type AgentsFileView } from "./use-project-files";

const byteLength = (text: string) => new TextEncoder().encode(text).length;

function Body({ state }: { state: AgentsFileState }) {
	const t = useT();
	if (state.status === "ok")
		return (
			<pre className="v2-proj-agents" data-testid="v2-proj-agents-text">
				{state.text}
			</pre>
		);
	if (state.status === "error")
		return (
			<p className="v2-proj-error" role="alert">
				{t("workbench.v2Projects.loadFailed")}：{state.error}
			</p>
		);
	const key = {
		loading: "agentsLoading",
		untrusted: "agentsUntrusted",
		missing: "agentsMissing",
		tooLarge: "agentsTooLarge",
	} as const;
	return (
		<p className="v2-proj-empty" data-testid={`v2-proj-agents-${state.status}`}>
			{t(`workbench.v2Projects.${key[state.status]}`)}
		</p>
	);
}

/** 编辑态：保存前二次确认（会读进每次会话的上下文），取消确认不写；超过 64 KB 不让保存 */
function Editor({
	cwd,
	initial,
	view,
	onDone,
}: {
	cwd: string;
	initial: string;
	view: AgentsFileView;
	onDone: () => void;
}) {
	const t = useT();
	const [draft, setDraft] = useState(initial);
	const [busy, setBusy] = useState(false);
	const tooLong = byteLength(draft) > PROJECT_AGENTS_MAX_BYTES;
	const save = async () => {
		setBusy(true);
		try {
			const file = await saveProjectAgents(cwd, draft, t);
			if (!file) return;
			view.replace(file);
			onDone();
		} catch (error) {
			failToast(error);
		} finally {
			setBusy(false);
		}
	};
	return (
		<>
			<textarea
				className="v2-proj-agents is-editing"
				aria-label={t("workbench.v2Projects.agentsTitle")}
				data-testid="v2-proj-agents-editor"
				value={draft}
				onChange={(e) => setDraft(e.target.value)}
			/>
			<div className="v2-proj-actions">
				{tooLong && <span className="v2-proj-note is-err">{t("workbench.v2Projects.agentsTooLong")}</span>}
				<button type="button" className="v2-bot-btn" disabled={busy} onClick={onDone}>
					{t("common.cancel")}
				</button>
				<button
					type="button"
					className="v2-bot-btn is-primary"
					disabled={busy || tooLong}
					onClick={() => void save()}
				>
					{t("workbench.v2Projects.agentsSave")}
				</button>
			</div>
		</>
	);
}

/**
 * 课题研究口径 = 项目根目录的 AGENTS.md（负责人定，每次会话都会读进上下文）。
 * 读写走后端 `projectSpace.readProjectAgents / writeProjectAgents`（只限已登记、已信任项目，≤64 KB）；
 * 未信任的项目只读（不显示正文、没有编辑），超出上限的文件只给「用默认编辑器打开」。
 */
export function ProjectAgentsFile({ cwd, view }: { cwd: string; view: AgentsFileView }) {
	const t = useT();
	const [editing, setEditing] = useState(false);
	const { state } = view;
	const editable = state.status === "ok" || state.status === "missing";
	return (
		<section className="v2-proj-section" data-testid="v2-proj-agents">
			<div className="v2-proj-section-head">
				<span>{t("workbench.v2Projects.agentsTitle")}</span>
				<span className="v2-proj-mono">{t("workbench.v2Projects.agentsHint")}</span>
			</div>
			{editing && editable ? (
				<Editor
					cwd={cwd}
					initial={state.status === "ok" ? state.text : ""}
					view={view}
					onDone={() => setEditing(false)}
				/>
			) : (
				<>
					<Body state={state} />
					{state.status !== "loading" && state.status !== "error" && (
						<div className="v2-proj-actions">
							<button type="button" className="v2-bot-btn" onClick={() => fileActionIn(cwd, "reveal")}>
								{t("workbench.v2Projects.reveal")}
							</button>
							{(state.status === "ok" || state.status === "tooLarge") && (
								<button
									type="button"
									className="v2-bot-btn"
									onClick={() => fileActionIn(cwd, "openDefault", AGENTS_FILE)}
								>
									{t("workbench.v2Projects.openEditor")}
								</button>
							)}
							{editable && (
								<button type="button" className="v2-bot-btn" onClick={() => setEditing(true)}>
									{t("workbench.v2Projects.agentsEdit")}
								</button>
							)}
						</div>
					)}
				</>
			)}
		</section>
	);
}
