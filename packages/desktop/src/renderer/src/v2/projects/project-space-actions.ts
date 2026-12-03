import type { SessionMeta } from "@drone/shared";
import { getPi } from "../../api";
import type { useT } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useProjectsStore } from "../../stores/projects";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { askConfirm } from "../confirm-store";
import { useSidebarPrefs } from "../sidebar-prefs";
import { setProjectArchived, setProjectMeta } from "./use-project-meta";

type T = ReturnType<typeof useT>;

/** 项目空间的动作：每一项都由用户点击触发（浏览本身不调用这里的任何写入或弹窗） */

export const failToast = (error: unknown) =>
	pushToast("error", "contextMenu.failed", String((error as Error)?.message ?? error));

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

/** 「在访达中打开」/「用默认编辑器打开」：宿主文件动作，限定在项目目录内解析 */
export function fileActionIn(cwd: string, action: "reveal" | "openDefault", target = cwd): void {
	void getPi().fileAction(action, target, cwd, null).catch(failToast);
}

/** 归档：二次确认后只在本机偏好里收起，不删任何文件、会话或记忆 */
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

export interface NewProjectInput {
	name: string;
	description: string;
	defaultHost: string;
}

/**
 * 新建研究项目：只走现有 `addProject()`（选文件夹 + 信任确认）。选了文件夹才把名称记成侧栏显示名、
 * 简介与默认主机写进课题元数据；取消选择什么都不写。返回新项目目录或 null。
 */
export async function createProject(input: NewProjectInput): Promise<string | null> {
	const before = useProjectsStore.getState();
	await before.addProject();
	const after = useProjectsStore.getState();
	const changed = after.addedProjects !== before.addedProjects || after.selectedCwd !== before.selectedCwd;
	const cwd = changed ? after.selectedCwd : null;
	if (!cwd) return null;
	if (input.name.trim()) useSidebarPrefs.getState().setAlias(cwd, input.name);
	setProjectMeta(cwd, { description: input.description, defaultHost: input.defaultHost });
	setProjectArchived(cwd, false);
	pushToast("info", "workbench.v2Projects.created", input.name.trim() || cwd);
	return cwd;
}
