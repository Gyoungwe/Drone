import {
	isModelHidden as checkModelHidden,
	type ModelPrefs,
	modelPrefKey,
	SUBAGENT_THINKING_LEVELS,
	type SubagentThinkingLevel,
} from "@drone/shared";
import { JsonStore } from "../json-store";

/** 落盘内容 = 公开的 ModelPrefs + 只经专门接口读写的轻量摘要模型（translationModel 由 translation-model.ts 独立读写，避免缓存互相覆盖） */
type StoredPrefs = ModelPrefs & { summaryModel?: string };

function copyPrefs(prefs: StoredPrefs): StoredPrefs {
	return {
		hiddenModels: Object.fromEntries(
			Object.entries(prefs.hiddenModels).map(([provider, ids]) => [provider, [...ids]]),
		),
		...(prefs.hiddenProviders?.length ? { hiddenProviders: [...prefs.hiddenProviders] } : {}),
		...(prefs.shownModels?.length ? { shownModels: [...prefs.shownModels] } : {}),
		subagentModels: { ...prefs.subagentModels },
		subagentThinking: { ...prefs.subagentThinking },
		backgroundReviewerModel: prefs.backgroundReviewerModel,
		...(prefs.summaryModel ? { summaryModel: prefs.summaryModel } : {}),
	};
}

/** 对外返回（IPC 契约 additionalProperties: false）：去掉只在落盘里的字段 */
function publicPrefs(prefs: StoredPrefs): ModelPrefs {
	const copy = copyPrefs(prefs);
	delete copy.summaryModel;
	return copy;
}

function normalizeStringMap(value: unknown): Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return Object.fromEntries(
		Object.entries(value).flatMap(([key, item]) => {
			const cleanKey = key.trim();
			const cleanValue = typeof item === "string" ? item.trim() : "";
			return cleanKey && cleanValue ? [[cleanKey, cleanValue]] : [];
		}),
	);
}

function normalizeHiddenModels(value: unknown): Record<string, string[]> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return Object.fromEntries(
		Object.entries(value).flatMap(([provider, ids]) => {
			const cleanProvider = provider.trim();
			if (!cleanProvider || !Array.isArray(ids)) return [];
			const cleanIds = [
				...new Set(ids.filter((id): id is string => typeof id === "string").map((id) => id.trim())),
			]
				.filter(Boolean)
				.sort();
			return cleanIds.length ? [[cleanProvider, cleanIds]] : [];
		}),
	);
}

function normalizeStringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return [...new Set(value.filter((item): item is string => typeof item === "string").map((s) => s.trim()))]
		.filter(Boolean)
		.sort();
}

function normalizeStoredPrefs(data: Partial<StoredPrefs>): StoredPrefs {
	const rawThinking = normalizeStringMap(data.subagentThinking);
	const subagentThinking = Object.fromEntries(
		Object.entries(rawThinking).filter((entry): entry is [string, SubagentThinkingLevel] =>
			SUBAGENT_THINKING_LEVELS.includes(entry[1] as SubagentThinkingLevel),
		),
	);
	const hiddenProviders = normalizeStringList(data.hiddenProviders);
	const shownModels = normalizeStringList(data.shownModels);
	return {
		hiddenModels: normalizeHiddenModels(data.hiddenModels),
		...(hiddenProviders.length ? { hiddenProviders } : {}),
		...(shownModels.length ? { shownModels } : {}),
		subagentModels: normalizeStringMap(data.subagentModels),
		subagentThinking,
		backgroundReviewerModel: data.backgroundReviewerModel === true,
		...(typeof data.summaryModel === "string" && data.summaryModel.trim()
			? { summaryModel: data.summaryModel.trim() }
			: {}),
	};
}

/** 用户级模型偏好（<agentDir>/drone/model-prefs.json）：隐藏模型 + 子代理指定模型。 */
export class ModelPrefsService {
	private cache: StoredPrefs | null = null;
	private writeOrder = 0;
	private appliedOrder = 0;

	constructor(private readonly configPath: string) {}

	private store(): JsonStore<Partial<StoredPrefs>> {
		return new JsonStore<Partial<StoredPrefs>>({
			path: this.configPath,
			storageId: "agent-model-prefs",
			defaultValue: () => ({}),
		});
	}

	private async read(): Promise<StoredPrefs> {
		if (this.cache) return this.cache;
		const seqBefore = this.writeOrder;
		// 损坏/缺失回退空配置（JsonStore 保证）；字段级规整仍在服务层
		const prefs = normalizeStoredPrefs(await this.store().read());
		// 若读盘期间有并发 mutate 已落盘，不得用陈旧读盘结果覆写新缓存
		if (this.cache) return this.cache;
		if (seqBefore === this.writeOrder) this.cache = prefs;
		return prefs;
	}

	/** 在 JsonStore 串行 update 内基于最新落盘态修改，写成功后按提交顺序刷新内存缓存。 */
	private async mutate(mutator: (prefs: StoredPrefs) => void): Promise<StoredPrefs> {
		let committed: StoredPrefs | undefined;
		let order = 0;
		await this.store().update((current) => {
			const prefs = normalizeStoredPrefs(current);
			mutator(prefs);
			committed = prefs;
			order = ++this.writeOrder;
			return {
				...current,
				...prefs,
				...(prefs.hiddenProviders?.length ? {} : { hiddenProviders: undefined }),
				...(prefs.shownModels?.length ? {} : { shownModels: undefined }),
				...(prefs.summaryModel ? {} : { summaryModel: undefined }),
			};
		});
		const next = committed ?? normalizeStoredPrefs({});
		if (order >= this.appliedOrder) {
			this.cache = next;
			this.appliedOrder = order;
		}
		return next;
	}

	async getPrefs(): Promise<ModelPrefs> {
		return publicPrefs(await this.read());
	}

	async isModelHidden(provider: string, modelId: string): Promise<boolean> {
		return checkModelHidden(await this.read(), provider, modelId);
	}

	async setModelHidden(provider: string, modelId: string, hidden: boolean): Promise<ModelPrefs> {
		const cleanProvider = provider.trim();
		const cleanModelId = modelId.trim();
		if (!cleanProvider || !cleanModelId) throw new Error("provider and modelId are required");
		const prefs = await this.mutate((draft) => {
			if (draft.hiddenProviders?.includes(cleanProvider)) {
				const shown = new Set(draft.shownModels ?? []);
				const key = modelPrefKey(cleanProvider, cleanModelId);
				if (hidden) shown.delete(key);
				else shown.add(key);
				if (shown.size) draft.shownModels = [...shown].sort();
				else delete draft.shownModels;
				return;
			}
			const ids = new Set(draft.hiddenModels[cleanProvider] ?? []);
			if (hidden) ids.add(cleanModelId);
			else ids.delete(cleanModelId);
			if (ids.size) draft.hiddenModels[cleanProvider] = [...ids].sort();
			else delete draft.hiddenModels[cleanProvider];
		});
		return publicPrefs(prefs);
	}

	/** `hidden=false` stores the full checked model set as a strict provider whitelist. */
	async setModelsHidden(provider: string, modelIds: string[], hidden: boolean): Promise<ModelPrefs> {
		const cleanProvider = provider.trim();
		if (!cleanProvider) throw new Error("provider is required");
		const ids = [...new Set(modelIds.map((id) => id.trim()).filter(Boolean))].sort();
		if (!ids.length) return publicPrefs(await this.read());
		const prefs = await this.mutate((draft) => {
			if (!hidden) {
				const providers = new Set(draft.hiddenProviders ?? []);
				providers.add(cleanProvider);
				draft.hiddenProviders = [...providers].sort();
				const prefix = `${cleanProvider}/`;
				const remainingShown = (draft.shownModels ?? []).filter((key) => !key.startsWith(prefix));
				draft.shownModels = [
					...new Set([...remainingShown, ...ids.map((id) => modelPrefKey(cleanProvider, id))]),
				].sort();
				delete draft.hiddenModels[cleanProvider];
				return;
			}
			if (draft.hiddenProviders?.includes(cleanProvider)) {
				const shown = new Set(draft.shownModels ?? []);
				for (const id of ids) {
					const key = modelPrefKey(cleanProvider, id);
					shown.delete(key);
				}
				if (shown.size) draft.shownModels = [...shown].sort();
				else delete draft.shownModels;
				return;
			}
			const set = new Set(draft.hiddenModels[cleanProvider] ?? []);
			for (const id of ids) set.add(id);
			if (set.size) draft.hiddenModels[cleanProvider] = [...set].sort();
			else delete draft.hiddenModels[cleanProvider];
		});
		return publicPrefs(prefs);
	}

	/** Provider 级「默认隐藏全部模型」持久策略：hidden=true 进入默认隐藏模式并清空该 Provider 放行白名单；false 退出并显示全部。 */
	async setProviderHidden(provider: string, hidden: boolean): Promise<ModelPrefs> {
		const cleanProvider = provider.trim();
		if (!cleanProvider) throw new Error("provider is required");
		const prefix = `${cleanProvider}/`;
		const prefs = await this.mutate((draft) => {
			const providers = new Set(draft.hiddenProviders ?? []);
			if (hidden) providers.add(cleanProvider);
			else providers.delete(cleanProvider);
			if (providers.size) draft.hiddenProviders = [...providers].sort();
			else delete draft.hiddenProviders;

			const remainingShown = (draft.shownModels ?? []).filter((key) => !key.startsWith(prefix));
			if (remainingShown.length) draft.shownModels = remainingShown;
			else delete draft.shownModels;

			delete draft.hiddenModels[cleanProvider];
		});
		return publicPrefs(prefs);
	}

	async setSubagentModel(agent: string, modelRef: string | null): Promise<ModelPrefs> {
		const cleanAgent = agent.trim();
		if (!cleanAgent) throw new Error("agent is required");
		const cleanModelRef = modelRef?.trim() ?? "";
		const prefs = await this.mutate((draft) => {
			if (cleanModelRef) draft.subagentModels[cleanAgent] = cleanModelRef;
			else delete draft.subagentModels[cleanAgent];
		});
		return publicPrefs(prefs);
	}

	async getSubagentModel(agent: string): Promise<string | undefined> {
		return (await this.read()).subagentModels[agent];
	}

	async setSubagentThinking(agent: string, level: SubagentThinkingLevel | null): Promise<ModelPrefs> {
		const cleanAgent = agent.trim();
		if (!cleanAgent) throw new Error("agent is required");
		if (level !== null && !SUBAGENT_THINKING_LEVELS.includes(level))
			throw new Error("invalid subagent thinking level");
		const prefs = await this.mutate((draft) => {
			if (level) draft.subagentThinking[cleanAgent] = level;
			else delete draft.subagentThinking[cleanAgent];
		});
		return publicPrefs(prefs);
	}

	async getSubagentThinking(agent: string): Promise<SubagentThinkingLevel | undefined> {
		return (await this.read()).subagentThinking[agent];
	}

	async setBackgroundReviewerModel(enabled: boolean): Promise<ModelPrefs> {
		const prefs = await this.mutate((draft) => {
			draft.backgroundReviewerModel = enabled === true;
		});
		return publicPrefs(prefs);
	}

	/** 轻量摘要模型（provider/model）；null / 空串 = 跟随当前会话模型 */
	async setSummaryModel(modelRef: string | null): Promise<string | null> {
		const clean = modelRef?.trim() ?? "";
		if (clean && !/^[^/\s]+\/\S+$/.test(clean)) throw new Error("summary model must be provider/model");
		const prefs = await this.mutate((draft) => {
			if (clean) draft.summaryModel = clean;
			else delete draft.summaryModel;
		});
		return prefs.summaryModel ?? null;
	}

	async getSummaryModel(): Promise<string | undefined> {
		return (await this.read()).summaryModel;
	}
}
