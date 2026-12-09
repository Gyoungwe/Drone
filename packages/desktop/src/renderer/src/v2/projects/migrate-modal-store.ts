import type { ProjectMigrationResult } from "@drone/shared";
import { create } from "zustand";
import type { useT } from "../../i18n";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { useSidebarPrefs } from "../sidebar-prefs";
import { migrateProjectLocalState } from "./use-project-meta";

type T = ReturnType<typeof useT>;

interface MigrateModalStore {
	sourceCwd: string | null;
	open: (sourceCwd: string) => void;
	close: () => void;
}

/** 项目目录迁移弹窗的轻量触发信号：工作区配置按钮与侧栏项目右键菜单共用，不改动 AppV2。 */
export const useMigrateModalStore = create<MigrateModalStore>((set) => ({
	sourceCwd: null,
	open: (sourceCwd) => set({ sourceCwd }),
	close: () => set({ sourceCwd: null }),
}));

function formatMigrationNotes(result: ProjectMigrationResult, t: T): string[] {
	const notes: string[] = [];
	if (result.skippedMetaConflict) notes.push(t("workbench.v2Projects.migrate.noteSkippedMeta"));
	if (result.skippedAgentsConflict) notes.push(t("workbench.v2Projects.migrate.noteSkippedAgents"));
	if (result.failedSessions.length > 0) {
		notes.push(t("workbench.v2Projects.migrate.noteFailedSessions", { count: result.failedSessions.length }));
	}
	return notes;
}

/** 迁移成功后的渲染端收尾：迁别名/隐藏/归档偏好、关旧会话标签、刷新名册并选中目标目录。 */
export async function finishProjectMigrationUi(
	sourceCwd: string,
	result: ProjectMigrationResult,
	t: T,
): Promise<void> {
	useSidebarPrefs.getState().migrateProjectPath(sourceCwd, result.targetRoot);
	if (result.sourceRoot !== sourceCwd) {
		useSidebarPrefs.getState().migrateProjectPath(result.sourceRoot, result.targetRoot);
	}
	migrateProjectLocalState(sourceCwd, result.targetRoot);
	if (result.sourceRoot !== sourceCwd) {
		migrateProjectLocalState(result.sourceRoot, result.targetRoot);
	}

	const sessionsState = useSessionsStore.getState();
	for (const s of sessionsState.sessions) {
		if (s.cwd === sourceCwd || s.cwd === result.sourceRoot) {
			await sessionsState.closeSession(s.sessionId).catch(() => undefined);
		}
	}

	await useProjectsStore.getState().load();
	useProjectsStore.getState().select(result.targetRoot);

	const memories = result.migratedMemoryFiles + result.migratedObservations;
	const notes = formatMigrationNotes(result, t);
	const detail = notes.length
		? t("workbench.v2Projects.migrate.doneWithNotes", {
				sessions: result.migratedSessions,
				memories,
				notes: notes.join("；"),
			})
		: t("workbench.v2Projects.migrate.done", { sessions: result.migratedSessions, memories });
	pushToast(
		result.failedSessions.length > 0 ? "warning" : "info",
		"workbench.v2Projects.migrate.title",
		detail,
	);
}
