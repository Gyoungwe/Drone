import { create } from "zustand";
import { getPi } from "../api";
import { getDailyDirCached, initDailyDir } from "../lib/daily";
import type { BotRow } from "../stores/bots";
import { useProjectsStore } from "../stores/projects";
import { useSessionsStore } from "../stores/sessions";
import { pushToast } from "../stores/toasts";
import { useTranscriptStore } from "../stores/transcript";
import { useUiStore } from "../stores/ui";

export const MAIN_BOT_ID = "main";

interface DraftBotState {
	/** 草稿/新会话预选的对话助手 id；null 或 "main" 代表默认主助手（蜜蜂） */
	draftBotId: string | null;
	setDraftBotId: (botId: string | null) => void;
	reset: () => void;
}

export const useDraftBotStore = create<DraftBotState>((set) => ({
	draftBotId: null,
	setDraftBotId: (botId) => set({ draftBotId: botId && botId !== MAIN_BOT_ID ? botId : null }),
	reset: () => set({ draftBotId: null }),
}));

export interface ResolvedSessionBot {
	id: string;
	name: string;
	avatar?: string;
	source?: "builtin" | "user" | "project";
}

/** 解析非 main 会话的专职 bot 展示信息；main 或空返回 null。 */
export function resolveSessionBot(
	botId: string | undefined | null,
	rows: readonly BotRow[],
): ResolvedSessionBot | null {
	const id = botId?.trim();
	if (!id || id === MAIN_BOT_ID) return null;
	const found = rows.find((row) => row.bot.id === id)?.bot;
	return {
		id,
		name: found?.name ?? id,
		avatar: found?.avatar,
		source: found?.source,
	};
}

export interface StartBotSessionOptions {
	/** 是否切到主对话页（默认 true，保持 Bot 页「发起独立会话」行为）。 */
	navigate?: boolean;
	/** 是否把新会话设为主对话页 activeSessionId 并更新全局 cwd（默认 true）。 */
	activateInMainChat?: boolean;
}

/** 从 Bot 设置页、提议卡片或伴读面板发起某个 bot 的会话。 */
export async function startBotSession(
	botId: string,
	cwd?: string | null,
	options?: StartBotSessionOptions,
): Promise<string | undefined> {
	const sessions = useSessionsStore.getState();
	const navigate = options?.navigate ?? true;
	const activateInMainChat = options?.activateInMainChat ?? true;
	const targetCwd =
		cwd ?? (activateInMainChat ? sessions.cwd : null) ?? getDailyDirCached() ?? (await initDailyDir());
	if (!targetCwd) {
		pushToast("warning", "toast.sessionCreateFailed");
		return undefined;
	}
	try {
		const meta = await getPi().createSession({
			cwd: targetCwd,
			...sessions.currentModel,
			thinkingLevel: sessions.thinkingLevel,
			...(botId && botId !== MAIN_BOT_ID ? { initialBotId: botId } : {}),
		});
		const enriched = botId && botId !== MAIN_BOT_ID && !meta.botId ? { ...meta, botId } : meta;
		useSessionsStore.setState((state) => ({
			sessions: [...state.sessions, enriched],
			...(activateInMainChat ? { activeSessionId: enriched.sessionId, cwd: targetCwd } : {}),
		}));
		useTranscriptStore.getState().resetSession(enriched.sessionId);
		if (activateInMainChat) useDraftBotStore.getState().reset();
		if (navigate) useUiStore.getState().setView("chat");
		void useProjectsStore.getState().load();
		return enriched.sessionId;
	} catch (error) {
		pushToast("warning", "toast.sessionCreateFailed", error instanceof Error ? error.message : String(error));
		return undefined;
	}
}
