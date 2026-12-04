import { getPi } from "../../api";
import { useSessionsStore } from "../../stores/sessions";

export interface ModelRef {
	provider: string;
	modelId: string;
}

export const refKey = (ref: ModelRef | null | undefined): string =>
	ref ? `${ref.provider}/${ref.modelId}` : "";

export function parseRef(key: string): ModelRef | null {
	const slash = key.indexOf("/");
	return slash > 0 ? { provider: key.slice(0, slash), modelId: key.slice(slash + 1) } : null;
}

/** 新任务默认模型 = ui-state 里的 currentModel（启动 / 新建会话从这里取） */
export async function loadDefaultModel(): Promise<ModelRef | null> {
	return (await getPi().loadUiState())?.currentModel ?? null;
}

/**
 * 设为新任务默认模型。没有进行中的会话（空 / 草稿）时走会话 store 的同一路径（含思考深度收缩与回滚）；
 * 有进行中的会话时只改默认，不切换正在跑的会话。
 */
export async function setDefaultModel(ref: ModelRef): Promise<void> {
	const sessions = useSessionsStore.getState();
	const active = sessions.sessions.find((s) => s.sessionId === sessions.activeSessionId);
	if (!active?.sessionFile) {
		await sessions.setCurrentModel(ref.provider, ref.modelId);
		return;
	}
	await getPi().saveUiState({ currentModel: ref });
}

/** 轻量摘要模型（model-prefs.json，专门接口，不在公开的 ModelPrefs 里）；"" = 跟随当前会话模型 */
export async function loadSummaryModel(): Promise<string> {
	return (await getPi().getSummaryModel()) ?? "";
}

/** 写入并返回写后的值（provider/model 或 ""） */
export async function setSummaryModel(ref: ModelRef | null): Promise<string> {
	return (await getPi().setSummaryModel(ref ? refKey(ref) : null)) ?? "";
}

/** pi-research web_search 默认搜索模型 */
export const DEFAULT_SEARCH_MODEL = "deepseek/deepseek-flash";

/** 搜索模型（settings.json 的 pi-research.searchModel）；"" = 回落默认 deepseek/deepseek-flash */
export async function loadSearchModel(): Promise<string> {
	return (await getPi().getSearchModel()) ?? "";
}

/** 写入并返回写后的值（provider/model 或 ""） */
export async function setSearchModel(ref: ModelRef | null): Promise<string> {
	return (await getPi().setSearchModel(ref ? refKey(ref) : null)) ?? "";
}
