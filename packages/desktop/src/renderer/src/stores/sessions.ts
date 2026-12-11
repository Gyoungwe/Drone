import type { AvailableModel, PermissionMode, SessionMeta } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { optimisticUpdate } from "../lib/optimistic";
import { COMPOSER_FOCUS_EVENT, useDraftStore } from "./drafts";
import { chooseInitialModel, createSessionModelActions, errText } from "./sessions-model-selection";
import {
	loadSessionBundle,
	persistTabs,
	restoreSavedTabs,
	selectActiveSession,
} from "./sessions-tabs-persistence";
import { useSubagentSessionsStore } from "./subagent-sessions";
import { useSubagentsStore } from "./subagents";
import { pushToast } from "./toasts";
import { useTranscriptStore } from "./transcript";
import { useUiStore } from "./ui";

export { chooseInitialModel, selectActiveSession };

/** 草稿会话 id 前缀：新会话 tab 的占位条目，只存在于 renderer 内存，后端永远不会看到 */
export const DRAFT_SESSION_PREFIX = "draft:";

export function isDraftSessionId(sessionId: string | null | undefined): boolean {
	return typeof sessionId === "string" && sessionId.startsWith(DRAFT_SESSION_PREFIX);
}

/** 后端真值写入本 map（default = 删 key，保持「缺 key = default」语义） */
function applyBackendPermissionMode(sessionId: string, mode: PermissionMode): void {
	useSessionsStore.setState((state) => {
		const permissionModes = { ...state.permissionModes };
		if (mode === "default") delete permissionModes[sessionId];
		else permissionModes[sessionId] = mode;
		return { permissionModes };
	});
}

interface SessionsStore {
	sessions: SessionMeta[];
	activeSessionId: string | null;
	cwd: string | null;
	models: AvailableModel[];
	currentModel: { provider: string; modelId: string } | null;
	thinkingLevel: string;
	/** 项目信任决策完成计数：ensureProjectTrust 应答后 +1，驱动 draft 斜杠菜单按新决策重拉 */
	trustVersion: number;
	/** 按会话权限模式（缺 key = default；draft id 为 key 的条目是 renderer 内存态，转正时由 ensureSession 应用到后端） */
	permissionModes: Record<string, PermissionMode>;
	createSession: (
		cwd?: string,
		replaceDraftId?: string,
		initialBotId?: string,
		opts?: { activate?: boolean },
	) => Promise<string | undefined>;
	createDraftSession: (cwd?: string) => void;
	setDraftCwd: (cwd: string) => void;
	switchSession: (sessionId: string) => void;
	reorderSessions: (fromId: string, toId: string) => void;
	closeSession: (sessionId: string) => Promise<void>;
	openFromHistory: (filePath: string) => Promise<void>;
	forkSession: (ref: { entryId?: string; text?: string }) => Promise<string | undefined>;
	recallMessage: (ref: { entryId?: string; text?: string; timestamp?: number }) => Promise<void>;
	restoreTabs: () => Promise<void>;
	updateSessionName: (sessionId: string, name: string | undefined) => void;
	pickDirectory: () => Promise<void>;
	loadModels: () => Promise<void>;
	setCurrentModel: (provider: string, modelId: string) => Promise<void>;
	setThinkingLevel: (level: string) => Promise<void>;
	setSessionPermissionMode: (sessionId: string, mode: PermissionMode) => Promise<void>;
}

export const useSessionsStore = create<SessionsStore>((set, get) => ({
	sessions: [],
	activeSessionId: null,
	cwd: null,
	models: [],
	currentModel: null,
	thinkingLevel: "medium",
	trustVersion: 0,
	permissionModes: {},

	createSession: async (cwd, replaceDraftId, initialBotId, opts) => {
		const targetCwd = cwd ?? get().cwd;
		if (!targetCwd) return;
		const activate = opts?.activate ?? true;
		try {
			const meta = await getPi().createSession({
				cwd: targetCwd,
				...get().currentModel,
				thinkingLevel: get().thinkingLevel,
				...(initialBotId ? { initialBotId } : {}),
			});
			const enriched = initialBotId && !meta.botId ? { ...meta, botId: initialBotId } : meta;
			set((state) => ({
				sessions: replaceDraftId
					? state.sessions.map((s) => (s.sessionId === replaceDraftId ? enriched : s))
					: [...state.sessions, enriched],
				...(activate ? { activeSessionId: enriched.sessionId, cwd: targetCwd } : {}),
				permissionModes: replaceDraftId
					? Object.fromEntries(Object.entries(state.permissionModes).filter(([id]) => id !== replaceDraftId))
					: state.permissionModes,
			}));
			useTranscriptStore.getState().resetSession(enriched.sessionId);
			if (activate) {
				useUiStore.getState().clearResourcePreview();
				useSubagentSessionsStore.getState().closeChildView();
			}
			persistTabs(get());
			void import("./projects").then(({ useProjectsStore }) => useProjectsStore.getState().load());
			return enriched.sessionId;
		} catch (error) {
			console.error("创建会话失败", error);
			pushToast("warning", "toast.sessionCreateFailed", errText(error));
		}
	},

	createDraftSession: (cwd) => {
		const targetCwd = cwd ?? get().cwd;
		if (!targetCwd) return;
		void getPi()
			.ensureProjectTrust(targetCwd)
			.then(() => set((s) => ({ trustVersion: s.trustVersion + 1 })))
			.catch((error) => {
				console.error("项目信任检查失败", error);
				pushToast("warning", "toast.trustFailed", errText(error));
			});
		const now = Date.now();
		const draft: SessionMeta = {
			sessionId: `${DRAFT_SESSION_PREFIX}${crypto.randomUUID()}`,
			cwd: targetCwd,
			model: get().currentModel,
			thinkingLevel: get().thinkingLevel,
			active: true,
			messageCount: 0,
			createdAt: now,
			modifiedAt: now,
		};
		set((state) => ({
			sessions: [...state.sessions, draft],
			activeSessionId: draft.sessionId,
			cwd: targetCwd,
		}));
		useUiStore.getState().clearResourcePreview();
		useSubagentSessionsStore.getState().closeChildView();
	},

	setDraftCwd: (cwd) => {
		void getPi()
			.ensureProjectTrust(cwd)
			.then(() => set((s) => ({ trustVersion: s.trustVersion + 1 })))
			.catch((error) => {
				console.error("项目信任检查失败", error);
				pushToast("warning", "toast.trustFailed", errText(error));
			});
		set((state) => {
			const active = selectActiveSession(state);
			if (active && isDraftSessionId(active.sessionId)) {
				return {
					cwd,
					sessions: state.sessions.map((s) => (s.sessionId === active.sessionId ? { ...s, cwd } : s)),
				};
			}
			return { cwd };
		});
	},

	switchSession: (sessionId) => {
		const changed = get().activeSessionId !== sessionId;
		set((state) => {
			const session = state.sessions.find((s) => s.sessionId === sessionId);
			return { activeSessionId: sessionId, cwd: session?.cwd ?? state.cwd };
		});
		if (changed) useUiStore.getState().clearResourcePreview();
		useSubagentSessionsStore.getState().closeChildView();
		if (!isDraftSessionId(sessionId)) persistTabs(get());
	},

	updateSessionName: (sessionId, name) =>
		set((state) => ({
			sessions: state.sessions.map((s) => (s.sessionId === sessionId ? { ...s, name } : s)),
		})),

	reorderSessions: (fromId, toId) => {
		const { sessions } = get();
		const from = sessions.findIndex((s) => s.sessionId === fromId);
		const to = sessions.findIndex((s) => s.sessionId === toId);
		if (from < 0 || to < 0 || from === to) return;
		const next = [...sessions];
		const [moved] = next.splice(from, 1);
		if (!moved) return;
		next.splice(to, 0, moved);
		set({ sessions: next });
		persistTabs(get());
	},

	closeSession: async (sessionId) => {
		const isDraft = isDraftSessionId(sessionId);
		if (!isDraft) {
			try {
				await getPi().closeSession(sessionId);
			} catch (error) {
				console.error("关闭会话失败", error);
				pushToast("warning", "toast.closeFailed", errText(error));
				return;
			}
		}
		const wasActive = get().activeSessionId === sessionId;
		useTranscriptStore.getState().resetSession(sessionId);
		useSubagentsStore.getState().clearSession(sessionId);
		useSubagentSessionsStore.getState().clearParent(sessionId);
		useDraftStore.getState().clearSession(sessionId);
		if (wasActive) {
			useUiStore.getState().clearResourcePreview();
			useSubagentSessionsStore.getState().closeChildView();
		}
		set((state) => {
			const sessions = state.sessions.filter((s) => s.sessionId !== sessionId);
			const activeSessionId =
				state.activeSessionId === sessionId ? (sessions[0]?.sessionId ?? null) : state.activeSessionId;
			const cwd = activeSessionId
				? (sessions.find((s) => s.sessionId === activeSessionId)?.cwd ?? state.cwd)
				: state.cwd;
			const permissionModes = { ...state.permissionModes };
			delete permissionModes[sessionId];
			return { sessions, activeSessionId, cwd, permissionModes };
		});
		if (!isDraft) persistTabs(get());
	},

	openFromHistory: async (filePath) => {
		try {
			const meta = await getPi().openSession(filePath);
			set((state) => ({
				sessions: [...state.sessions.filter((s) => s.sessionId !== meta.sessionId), meta],
				activeSessionId: meta.sessionId,
				cwd: meta.cwd,
			}));
			useUiStore.getState().clearResourcePreview();
			useSubagentSessionsStore.getState().closeChildView();
			await loadSessionBundle(meta.sessionId, applyBackendPermissionMode, { skipHistoryIfLive: true });
			persistTabs(get());
			void import("./projects").then(({ useProjectsStore }) => useProjectsStore.getState().load());
		} catch (error) {
			console.error("打开会话失败", error);
			pushToast("warning", "toast.sessionOpenFailed", errText(error));
		}
	},

	forkSession: async (ref) => {
		const { activeSessionId } = get();
		if (!activeSessionId || isDraftSessionId(activeSessionId)) return undefined;
		try {
			const meta = await getPi().forkSession(activeSessionId, ref);
			set((state) => ({
				sessions: [...state.sessions.filter((s) => s.sessionId !== meta.sessionId), meta],
				activeSessionId: meta.sessionId,
			}));
			useUiStore.getState().clearResourcePreview();
			useSubagentSessionsStore.getState().closeChildView();
			await loadSessionBundle(meta.sessionId, applyBackendPermissionMode);
			persistTabs(get());
			void import("./projects").then(({ useProjectsStore }) => useProjectsStore.getState().load());
			return meta.sessionId;
		} catch (error) {
			console.error("分叉会话失败", error);
			pushToast("warning", "toast.forkFailed", errText(error));
			return undefined;
		}
	},

	recallMessage: async (ref) => {
		const { activeSessionId } = get();
		if (!activeSessionId || isDraftSessionId(activeSessionId)) return;
		try {
			const recalled = await getPi().recallMessage(activeSessionId, ref);
			useDraftStore.getState().updateDraft(activeSessionId, (d) => ({
				...d,
				text: d.text ? `${d.text}\n${recalled.text}` : recalled.text,
				images: recalled.images.length > 0 ? [...d.images, ...recalled.images] : d.images,
			}));
			await loadSessionBundle(activeSessionId, applyBackendPermissionMode);
			window.dispatchEvent(new CustomEvent(COMPOSER_FOCUS_EVENT));
		} catch (error) {
			console.error("撤回消息失败", error);
			pushToast("warning", "toast.recallFailed", errText(error));
		}
	},

	restoreTabs: () =>
		restoreSavedTabs(
			(opened, activeId) => {
				const lastOpened = opened.at(-1);
				if (!lastOpened) return;
				set((state) => {
					const existing = state.sessions.filter((s) => !opened.some((o) => o.sessionId === s.sessionId));
					const sessions = [...existing, ...opened];
					const activeSessionId = state.activeSessionId ?? activeId ?? lastOpened.sessionId;
					const cwd = sessions.find((s) => s.sessionId === activeSessionId)?.cwd ?? null;
					return { sessions, activeSessionId, cwd };
				});
			},
			applyBackendPermissionMode,
			get,
		),

	pickDirectory: async () => {
		const cwd = await getPi().pickDirectory();
		if (cwd) get().setDraftCwd(cwd);
	},

	...createSessionModelActions(set, get, isDraftSessionId, selectActiveSession),

	setSessionPermissionMode: async (sessionId, mode) => {
		const setMode = (value: PermissionMode) =>
			set((state) => ({
				permissionModes:
					value === "default"
						? Object.fromEntries(Object.entries(state.permissionModes).filter(([id]) => id !== sessionId))
						: { ...state.permissionModes, [sessionId]: value },
			}));
		const previous = get().permissionModes[sessionId] ?? "default";
		const live = !isDraftSessionId(sessionId);
		await optimisticUpdate({
			apply: () => setMode(mode),
			sync: () => (live ? getPi().setPermissionMode(sessionId, mode) : Promise.resolve()),
			revert: () => setMode(previous),
			onError: (error) => {
				console.error("切换权限模式失败", error);
				pushToast("warning", "toast.permissionModeFailed", errText(error));
			},
		});
	},
}));
