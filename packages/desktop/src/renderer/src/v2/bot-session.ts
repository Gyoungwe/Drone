import { create } from "zustand";
import { getPi } from "../api";
import { getDailyDirCached } from "../lib/daily";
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

/** 从 Bot 设置页或提议卡片直接发起某个 bot 的独立会话并切入会话页。 */
export async function startBotSession(botId: string, cwd?: string | null): Promise<string | undefined> {
	const sessions = useSessionsStore.getState();
	const targetCwd = cwd ?? sessions.cwd ?? getDailyDirCached();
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
			activeSessionId: enriched.sessionId,
			cwd: targetCwd,
		}));
		useTranscriptStore.getState().resetSession(enriched.sessionId);
		useDraftBotStore.getState().reset();
		useUiStore.getState().setView("chat");
		void useProjectsStore.getState().load();
		return enriched.sessionId;
	} catch (error) {
		pushToast("warning", "toast.sessionCreateFailed", error instanceof Error ? error.message : String(error));
		return undefined;
	}
}
