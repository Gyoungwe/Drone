import { type ModelPrefs, SUBAGENT_THINKING_LEVELS, type SubagentThinkingLevel } from "@drone/shared";
import { JsonStore } from "../json-store";

/** 落盘内容 = 公开的 ModelPrefs + 只经专门接口读写的轻量摘要/翻译模型（不进公开契约） */
type StoredPrefs = ModelPrefs & { summaryModel?: string; translationModel?: string | null };

function copyPrefs(prefs: StoredPrefs): StoredPrefs {
	return {
		hiddenModels: Object.fromEntries(
			Object.entries(prefs.hiddenModels).map(([provider, ids]) => [provider, [...ids]]),
		),
		subagentModels: { ...prefs.subagentModels },
		subagentThinking: { ...prefs.subagentThinking },
		backgroundReviewerModel: prefs.backgroundReviewerModel,
		...(prefs.summaryModel ? { summaryModel: prefs.summaryModel } : {}),
		...(prefs.translationModel !== undefined ? { translationModel: prefs.translationModel } : {}),
	};
}

/** 对外返回（IPC 契约 additionalProperties: false）：去掉只在落盘里的字段 */
function publicPrefs(prefs: StoredPrefs): ModelPrefs {
	const copy = copyPrefs(prefs);
	delete copy.summaryModel;
	delete copy.translationModel;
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

/** 用户级模型偏好（<agentDir>/drone/model-prefs.json）：隐藏模型 + 子代理指定模型。 */
export class ModelPrefsService {
	private cache: StoredPrefs | null = null;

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
		// 损坏/缺失回退空配置（JsonStore 保证）；字段级规整仍在服务层
		const data = await this.store().read();
		const rawThinking = normalizeStringMap(data.subagentThinking);
		const subagentThinking = Object.fromEntries(
			Object.entries(rawThinking).filter((entry): entry is [string, SubagentThinkingLevel] =>
				SUBAGENT_THINKING_LEVELS.includes(entry[1] as SubagentThinkingLevel),
			),
		);
		const prefs: StoredPrefs = {
			hiddenModels: normalizeHiddenModels(data.hiddenModels),
			subagentModels: normalizeStringMap(data.subagentModels),
			subagentThinking,
			backgroundReviewerModel: data.backgroundReviewerModel === true,
			...(typeof data.summaryModel === "string" && data.summaryModel.trim()
				? { summaryModel: data.summaryModel.trim() }
				: {}),
			...(typeof data.translationModel === "string"
				? { translationModel: data.translationModel.trim() || null }
				: data.translationModel === null
					? { translationModel: null }
					: {}),
		};
		this.cache = prefs;
		return prefs;
	}

	private async write(prefs: StoredPrefs): Promise<void> {
		this.cache = prefs;
		await this.store().update((current) => ({
			...current,
			...prefs,
			...(prefs.summaryModel ? {} : { summaryModel: undefined }),
		}));
	}

	async getPrefs(): Promise<ModelPrefs> {
		return publicPrefs(await this.read());
	}

	async isModelHidden(provider: string, modelId: string): Promise<boolean> {
		return (await this.read()).hiddenModels[provider]?.includes(modelId) ?? false;
	}

	async setModelHidden(provider: string, modelId: string, hidden: boolean): Promise<ModelPrefs> {
		const cleanProvider = provider.trim();
		const cleanModelId = modelId.trim();
		if (!cleanProvider || !cleanModelId) throw new Error("provider and modelId are required");
		const prefs = copyPrefs(await this.read());
		const ids = new Set(prefs.hiddenModels[cleanProvider] ?? []);
		if (hidden) ids.add(cleanModelId);
		else ids.delete(cleanModelId);
		if (ids.size) prefs.hiddenModels[cleanProvider] = [...ids].sort();
		else delete prefs.hiddenModels[cleanProvider];
		await this.write(prefs);
		return publicPrefs(prefs);
	}

	async setModelsHidden(provider: string, modelIds: string[], hidden: boolean): Promise<ModelPrefs> {
		const cleanProvider = provider.trim();
		if (!cleanProvider) throw new Error("provider is required");
		const ids = [...new Set(modelIds.map((id) => id.trim()).filter(Boolean))].sort();
		if (!ids.length) return publicPrefs(await this.read());
		const prefs = copyPrefs(await this.read());
		const set = new Set(prefs.hiddenModels[cleanProvider] ?? []);
		if (hidden) {
			for (const id of ids) set.add(id);
		} else {
			for (const id of ids) set.delete(id);
		}
		if (set.size) prefs.hiddenModels[cleanProvider] = [...set].sort();
		else delete prefs.hiddenModels[cleanProvider];
		await this.write(prefs);
		return publicPrefs(prefs);
	}

	async setSubagentModel(agent: string, modelRef: string | null): Promise<ModelPrefs> {
		const cleanAgent = agent.trim();
		if (!cleanAgent) throw new Error("agent is required");
		const prefs = copyPrefs(await this.read());
		const cleanModelRef = modelRef?.trim() ?? "";
		if (cleanModelRef) prefs.subagentModels[cleanAgent] = cleanModelRef;
		else delete prefs.subagentModels[cleanAgent];
		await this.write(prefs);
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
		const prefs = copyPrefs(await this.read());
		if (level) prefs.subagentThinking[cleanAgent] = level;
		else delete prefs.subagentThinking[cleanAgent];
		await this.write(prefs);
		return publicPrefs(prefs);
	}

	async getSubagentThinking(agent: string): Promise<SubagentThinkingLevel | undefined> {
		return (await this.read()).subagentThinking[agent];
	}

	async setBackgroundReviewerModel(enabled: boolean): Promise<ModelPrefs> {
		const prefs = copyPrefs(await this.read());
		prefs.backgroundReviewerModel = enabled === true;
		await this.write(prefs);
		return publicPrefs(prefs);
	}

	/** 轻量摘要模型（provider/model）；null / 空串 = 跟随当前会话模型 */
	async setSummaryModel(modelRef: string | null): Promise<string | null> {
		const clean = modelRef?.trim() ?? "";
		if (clean && !/^[^/\s]+\/\S+$/.test(clean)) throw new Error("summary model must be provider/model");
		const prefs = copyPrefs(await this.read());
		if (clean) prefs.summaryModel = clean;
		else delete prefs.summaryModel;
		await this.write(prefs);
		return prefs.summaryModel ?? null;
	}

	async getSummaryModel(): Promise<string | undefined> {
		return (await this.read()).summaryModel;
	}
}
