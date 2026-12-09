import type { ProjectAgentsFile, ProjectSpaceItem, SessionMeta } from "@drone/shared";
import { getPi } from "../../api";
import type { useT } from "../../i18n";
import { formatErrorMessage as errorText } from "../../lib/format";
import { COMPOSER_FOCUS_EVENT, NEW_SESSION_DRAFT_KEY, useDraftStore } from "../../stores/drafts";
import { useKnowledgeStore } from "../../stores/knowledge";
import { deriveProjects, useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { askConfirm } from "../confirm-store";
import { startTaskIn } from "../project-actions";
import { useSidebarPrefs } from "../sidebar-prefs";
import { setProjectArchived, setProjectMeta } from "./use-project-meta";

type T = ReturnType<typeof useT>;

/** 项目空间的动作：每一项都由用户点击触发（浏览本身不调用这里的任何写入或弹窗） */

export const failToast = (error: unknown) => pushToast("error", "contextMenu.failed", errorText(error));

/** 「进入会话」：打开（已开则切过去）后切到聊天 */
export function enterSession(session: SessionMeta): void {
	if (!session.sessionFile) return;
	useKnowledgeStore.getState().close();
	void useProjectsStore
		.getState()
		.openSession(session)
		.then(() => useUiStore.getState().setView("chat"))
		.catch(failToast);
}

/** 从项目事项发起新会话：切到聊天新草稿，并将事项标题与完成标准预填进输入框 */
export function startSessionFromProjectItem(
	cwd: string,
	item: Pick<ProjectSpaceItem, "title" | "doneMeans">,
	doneMeansPrefix: string,
): void {
	const title = item.title.trim();
	const doneMeans = item.doneMeans?.trim();
	const prefill = doneMeans ? `${title}\n${doneMeansPrefix}${doneMeans}` : title;
	startTaskIn(cwd);
	const draftKey = useSessionsStore.getState().activeSessionId ?? NEW_SESSION_DRAFT_KEY;
	useDraftStore.getState().updateDraft(draftKey, (entry) => ({
		...entry,
		text: prefill,
	}));
	if (typeof window !== "undefined") {
		window.dispatchEvent(new Event(COMPOSER_FOCUS_EVENT));
	}
}

/** 「在访达中打开」/「用默认编辑器打开」：宿主文件动作，限定在项目目录内解析 */
export function fileActionIn(cwd: string, action: "reveal" | "openDefault", target = cwd): void {
	void getPi().fileAction(action, target, cwd, null).catch(failToast);
}

/**
 * 归档：二次确认后只在本机偏好里收起，不删任何文件、会话或记忆，也不动项目名册（仍是已登记项目，元数据与 AGENTS.md 照常可写）。
 * 与侧栏「删除项目」不同：那条会删会话并调 `removeProject` 从名册移除。
 */
export async function archiveProject(cwd: string, name: string, t: T): Promise<boolean> {
	const ok = await askConfirm({
		title: t("workbench.v2Projects.archiveConfirmTitle", { name }),
		body: t("workbench.v2Projects.archiveConfirmBody"),
		confirmLabel: t("workbench.v2Projects.archive"),
	});
	if (!ok) return false;
	setProjectArchived(cwd, true);
	pushToast("info", "workbench.v2Projects.archived", name);
	return true;
}

/** 保存 AGENTS.md：先二次确认（写明会读进每次会话的上下文），取消就不写；写入失败照常抛出 */
export async function saveProjectAgents(cwd: string, text: string, t: T): Promise<ProjectAgentsFile | null> {
	const ok = await askConfirm({
		title: t("workbench.v2Projects.agentsSaveTitle"),
		body: t("workbench.v2Projects.agentsSaveBody"),
		confirmLabel: t("workbench.v2Projects.agentsSave"),
	});
	if (!ok) return null;
	const file = await getPi().writeProjectAgents(cwd, text);
	pushToast("info", "workbench.v2Projects.agentsSaved");
	return file;
}

export interface NewProjectInput {
	name: string;
	description: string;
	defaultHost: string;
}

/** 新建时填的简介 / 默认主机：后端只给已信任项目写，先等信任确认（与添加项目时的询问是同一个在途弹窗） */
async function saveCreatedMeta(cwd: string, input: NewProjectInput): Promise<void> {
	const patch = {
		...(input.description.trim() ? { description: input.description } : {}),
		...(input.defaultHost ? { defaultHost: input.defaultHost } : {}),
	};
	if (!Object.keys(patch).length) return;
	try {
		if (!(await getPi().ensureProjectTrust(cwd)))
			return pushToast("info", "workbench.v2Projects.createMetaUntrusted");
		await setProjectMeta(cwd, patch);
	} catch (error) {
		pushToast("error", "workbench.v2Projects.createMetaFailed", errorText(error));
	}
}

/**
 * 新建研究项目：走项目名册 `addProject()`（选文件夹 + 信任确认 + 后端登记），登记失败给出提示、什么都不写。
 * 选了新文件夹才把名称记成侧栏显示名、简介与默认主机写进课题元数据；选到已有课题只切过去、不覆盖；取消选择什么都不写。
 * 返回项目目录或 null。
 */
export async function createProject(input: NewProjectInput): Promise<string | null> {
	const before = useProjectsStore.getState();
	try {
		await before.addProject();
	} catch (error) {
		pushToast("error", "workbench.v2Projects.createFailed", errorText(error));
		return null;
	}
	const after = useProjectsStore.getState();
	const changed = after.addedProjects !== before.addedProjects || after.selectedCwd !== before.selectedCwd;
	const cwd = changed ? after.selectedCwd : null;
	if (!cwd) return null;
	setProjectArchived(cwd, false);
	// 选到已有课题：只切过去，不拿弹窗里的名称 / 简介 / 主机覆盖它原有的设置
	if (deriveProjects(before).some((p) => p.cwd === cwd)) {
		pushToast("info", "workbench.v2Projects.createExisting", cwd);
		return cwd;
	}
	if (input.name.trim()) useSidebarPrefs.getState().setAlias(cwd, input.name);
	await saveCreatedMeta(cwd, input);
	pushToast("info", "workbench.v2Projects.created", input.name.trim() || cwd);
	return cwd;
}
