import type { PermissionMode, SavedTabs, SessionMeta } from "@drone/shared";
import { messagesToUIMessages } from "@drone/shared";
import { getPi } from "../api";
import { errText } from "./sessions-model-selection";
import { pushToast } from "./toasts";
import { useTranscriptStore } from "./transcript";

/** 并发恢复互斥：StrictMode 下 bootstrap effect 会并行调用 restoreTabs */
const restoreTabsState: { inflight: Promise<void> | null } = { inflight: null };

export interface TabsSnapshot {
	sessions: SessionMeta[];
	activeSessionId: string | null;
}

export function selectActiveSession(state: {
	sessions?: SessionMeta[];
	activeSessionId: string | null;
}): SessionMeta | undefined {
	return state.activeSessionId
		? state.sessions?.find((s) => s.sessionId === state.activeSessionId)
		: undefined;
}

/** 顶栏打开的会话持久化（重启恢复用）；由主进程写 userData/tabs.json，不依赖 renderer localStorage */
export function persistTabs(state: TabsSnapshot): void {
	try {
		getPi()
			.saveTabs({
				files: [...new Set(state.sessions.map((s) => s.sessionFile).filter((f): f is string => Boolean(f)))],
				activeFile: selectActiveSession(state)?.sessionFile ?? null,
			})
			.catch((error) => {
				console.error("tabs 持久化失败", error);
				pushToast("warning", "toast.tabsSaveFailed", errText(error));
			});
	} catch (error) {
		console.error("tabs 持久化失败", error);
		pushToast("warning", "toast.tabsSaveFailed", errText(error));
	}
}

/**
 * 打开会话时同步四件套：消息历史（可选跳过 live 态）、排队队列、todo 面板、权限模式。
 * 取数并行，应用顺序保持 history → queue → todos；权限模式对齐后端真值。
 */
export async function loadSessionBundle(
	sessionId: string,
	applyPermissionMode: (sessionId: string, mode: PermissionMode) => void,
	opts?: { skipHistoryIfLive?: boolean },
): Promise<void> {
	const skipHistory =
		opts?.skipHistoryIfLive === true &&
		useTranscriptStore.getState().bySession[sessionId]?.agentActive === true;
	const pi = getPi();
	const [history, followUpQueue, pendingQueue, todos, permissionMode] = await Promise.all([
		skipHistory ? Promise.resolve(null) : pi.getSessionMessages(sessionId),
		pi.getFollowUpMessages(sessionId),
		typeof pi.getPendingQueue === "function" ? pi.getPendingQueue(sessionId) : Promise.resolve(null),
		pi.getTodos(sessionId),
		pi.getPermissionMode(sessionId),
	]);
	const t = useTranscriptStore.getState();
	if (history) t.loadHistory(sessionId, messagesToUIMessages(history));
	if (Array.isArray(pendingQueue)) t.setPendingMessages(sessionId, pendingQueue);
	else t.setFollowUpQueue(sessionId, followUpQueue);
	t.loadTodos(sessionId, todos);
	applyPermissionMode(sessionId, permissionMode);
}

/** 恢复上次打开的标签页（并发互斥）。 */
export async function restoreSavedTabs(
	applyRestored: (opened: SessionMeta[], activeId: string | null) => void,
	applyPermissionMode: (sessionId: string, mode: PermissionMode) => void,
	getSnapshot: () => TabsSnapshot,
): Promise<void> {
	if (restoreTabsState.inflight) return restoreTabsState.inflight;
	restoreTabsState.inflight = (async () => {
		try {
			const saved: SavedTabs | null = await getPi().loadTabs();
			if (!saved || saved.files.length === 0) return;
			const opened: SessionMeta[] = [];
			const seen = new Set<string>();
			const seenFiles = new Set<string>();
			let activeId: string | null = null;
			for (const file of saved.files) {
				if (seenFiles.has(file)) continue;
				seenFiles.add(file);
				try {
					const meta = await getPi().openSession(file);
					if (seen.has(meta.sessionId)) continue;
					seen.add(meta.sessionId);
					opened.push(meta);
					if (meta.sessionFile === saved.activeFile) activeId = meta.sessionId;
				} catch {
					// 会话文件已被删除等：跳过
				}
			}
			await Promise.all(
				opened.map(async (meta) => {
					try {
						await loadSessionBundle(meta.sessionId, applyPermissionMode);
					} catch {
						// 单会话数据取不到不影响其它 tab 恢复
					}
				}),
			);
			if (opened.length === 0) return;
			applyRestored(opened, activeId);
			persistTabs(getSnapshot());
		} finally {
			restoreTabsState.inflight = null;
		}
	})();
	return restoreTabsState.inflight;
}
