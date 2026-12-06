import type { SessionMeta } from "@drone/shared";
import { useKnowledgeStore } from "../stores/knowledge";
import { useProjectsStore } from "../stores/projects";
import { useSessionsStore } from "../stores/sessions";
import { useUiStore } from "../stores/ui";

export type SessionNavTarget = "chat" | "projects";

export interface SessionNavOptions {
	onAfterSwitch?: (target: SessionNavTarget) => void;
}

/** 切至对话视图（桌面/移动共用入口，移动端通过 onAfterSwitch 同步 tab，不产生反向依赖）。 */
export function navigateToChatView(options?: SessionNavOptions): void {
	useUiStore.getState().setView("chat");
	options?.onAfterSwitch?.("chat");
}

/** 选中指定项目并切至项目视图。 */
export function navigateToProjectView(cwd: string, options?: SessionNavOptions): void {
	useProjectsStore.getState().select(cwd);
	useUiStore.getState().setView("projects");
	options?.onAfterSwitch?.("projects");
}

/** 打开侧栏中的会话（优先历史文件恢复，否则切换活跃会话），自动关闭知识阅读层并切到 chat。 */
export function openSidebarSession(session: SessionMeta, options?: SessionNavOptions): void {
	useKnowledgeStore.getState().close();
	if (session.sessionFile) void useProjectsStore.getState().openSession(session);
	else useSessionsStore.getState().switchSession(session.sessionId);
	navigateToChatView(options);
}
