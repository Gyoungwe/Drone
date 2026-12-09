import type { AvailableModel, SessionMeta } from "@drone/shared";
import { getPi } from "../api";
import { stripIpcErrorPrefix } from "../lib/format";
import { optimisticUpdate } from "../lib/optimistic";
import { clampThinkingLevel } from "../lib/thinking";
import { pushToast } from "./toasts";

const OPENAI_CODEX_PROVIDER = "openai-codex";
const OPENAI_CODEX_PREFERRED_MODELS = ["gpt-6.1-sol", "gpt-6-sol", "gpt-6-astra"] as const;
// 这些是 0.13.0 内置目录里作为首选项留下的旧 Codex 模型。用户明确选择的
// 其它旧模型仍然保留，升级只迁移 SDK 升级前自动选中的默认值。
const LEGACY_OPENAI_CODEX_DEFAULTS = new Set(["gpt-5.3-codex", "gpt-5.3-codex-spark", "gpt-5.6-sol"]);

export type ModelRef = { provider: string; modelId: string };

/** toast detail 展示：剥掉 Electron IPC 包装前缀（`Error invoking remote method 'x': Error: `），截断只留首段 */
export function errText(error: unknown): string | undefined {
	const raw = error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
	const clean = raw ? stripIpcErrorPrefix(raw) : undefined;
	return clean && clean.length > 140 ? `${clean.slice(0, 140)}…` : clean;
}

function latestOpenAICodexModel(models: AvailableModel[]): AvailableModel | undefined {
	for (const modelId of OPENAI_CODEX_PREFERRED_MODELS) {
		const model = models.find(
			(candidate) => candidate.provider === OPENAI_CODEX_PROVIDER && candidate.id === modelId,
		);
		if (model) return model;
	}
	return undefined;
}

/** Choose the initial model after a provider/catalog refresh, migrating legacy Codex defaults. */
export function chooseInitialModel(
	models: AvailableModel[],
	savedModel: ModelRef | null,
	currentModel: ModelRef | null,
): { model: ModelRef | null; migrated: boolean } {
	const available = (ref: ModelRef | null): ModelRef | null =>
		ref && models.some((candidate) => candidate.provider === ref.provider && candidate.id === ref.modelId)
			? ref
			: null;

	const saved = available(savedModel);
	if (saved && saved.provider === OPENAI_CODEX_PROVIDER && LEGACY_OPENAI_CODEX_DEFAULTS.has(saved.modelId)) {
		const preferred = latestOpenAICodexModel(models);
		if (preferred) return { model: { provider: preferred.provider, modelId: preferred.id }, migrated: true };
	}

	const retained = saved ?? available(currentModel);
	if (retained) return { model: retained, migrated: false };

	const preferredCodex = latestOpenAICodexModel(models.filter((model) => model.authed));
	const fallback = preferredCodex ?? models.find((model) => model.authed) ?? models[0];
	return {
		model: fallback ? { provider: fallback.provider, modelId: fallback.id } : null,
		migrated: false,
	};
}

interface ModelSelectionState {
	sessions: SessionMeta[];
	activeSessionId: string | null;
	models: AvailableModel[];
	currentModel: ModelRef | null;
	thinkingLevel: string;
}

type SetState = (
	partial: Partial<ModelSelectionState> | ((state: ModelSelectionState) => Partial<ModelSelectionState>),
) => void;

interface ModelActionDeps {
	set: SetState;
	get: () => ModelSelectionState;
	isDraft: (sessionId: string | null | undefined) => boolean;
	selectActive: (state: ModelSelectionState) => SessionMeta | undefined;
}

async function runLoadModels({
	set,
	get,
	isDraft,
}: Pick<ModelActionDeps, "set" | "get" | "isDraft">): Promise<void> {
	try {
		const models = await getPi().listModels();
		const saved = await getPi().loadUiState();
		const { model: nextCurrentModel, migrated } = chooseInitialModel(
			models,
			saved?.currentModel ?? null,
			get().currentModel,
		);
		const nextRecord = nextCurrentModel
			? models.find((m) => m.provider === nextCurrentModel.provider && m.id === nextCurrentModel.modelId)
			: undefined;
		const supported = nextRecord?.thinkingLevels;
		const rawLevel = saved?.thinkingLevel ?? get().thinkingLevel;
		const thinkingLevel =
			supported && supported.length > 0 ? clampThinkingLevel(rawLevel, supported) : rawLevel;
		set((state) => ({
			models,
			currentModel: nextCurrentModel,
			thinkingLevel,
			sessions: state.sessions.map((session) => {
				const ref = session.model;
				if (!isDraft(session.sessionId) || !ref) return session;
				return models.some((model) => model.provider === ref.provider && model.id === ref.modelId)
					? session
					: { ...session, model: nextCurrentModel };
			}),
		}));
		if (migrated && nextCurrentModel) {
			getPi()
				.saveUiState({ currentModel: nextCurrentModel })
				.catch((error) => console.error("模型默认迁移持久化失败", error));
		}
	} catch (error) {
		console.error("加载模型列表失败", error);
		pushToast("warning", "toast.modelsLoadFailed", errText(error));
	}
}

async function runSetCurrentModel(deps: ModelActionDeps, provider: string, modelId: string): Promise<void> {
	const { set, get, isDraft, selectActive } = deps;
	const { activeSessionId, currentModel: previousModel, thinkingLevel: previousLevel, models } = get();
	const previousSession = selectActive(get());
	const nextModel = models.find((m) => m.provider === provider && m.id === modelId);
	const thinkingLevel =
		nextModel?.thinkingLevels && nextModel.thinkingLevels.length > 0
			? clampThinkingLevel(previousLevel, nextModel.thinkingLevels)
			: previousLevel;
	const live = activeSessionId && !isDraft(activeSessionId);
	await optimisticUpdate({
		apply: () => {
			set((state) => ({
				currentModel: { provider, modelId },
				thinkingLevel,
				sessions: state.sessions.map((s) =>
					s.sessionId === activeSessionId ? { ...s, model: { provider, modelId }, thinkingLevel } : s,
				),
			}));
			getPi()
				.saveUiState({ currentModel: { provider, modelId }, thinkingLevel })
				.catch((error) => {
					console.error("ui-state 持久化失败", error);
					pushToast("warning", "toast.uiStateSaveFailed", errText(error));
				});
		},
		sync: () => (live ? getPi().setModel(activeSessionId, provider, modelId) : Promise.resolve()),
		revert: () => {
			set((state) => ({
				currentModel: previousModel,
				thinkingLevel: previousLevel,
				sessions: state.sessions.map((s) =>
					s.sessionId === activeSessionId
						? {
								...s,
								model: previousSession?.model ?? null,
								thinkingLevel: previousSession?.thinkingLevel ?? null,
							}
						: s,
				),
			}));
			getPi()
				.saveUiState({ currentModel: previousModel, thinkingLevel: previousLevel })
				.catch((e) => console.error("ui-state 回滚持久化失败", e));
		},
		onError: (error) => {
			console.error("切换模型失败", error);
			pushToast("warning", "toast.modelSwitchFailed", errText(error));
		},
	});
}

async function runSetThinkingLevel(deps: ModelActionDeps, level: string): Promise<void> {
	const { set, get, isDraft, selectActive } = deps;
	const { activeSessionId, thinkingLevel: previousLevel } = get();
	const previousSession = selectActive(get());
	const live = activeSessionId && !isDraft(activeSessionId);
	await optimisticUpdate({
		apply: () => {
			set((state) => ({
				thinkingLevel: level,
				sessions: state.sessions.map((s) =>
					s.sessionId === activeSessionId ? { ...s, thinkingLevel: level } : s,
				),
			}));
			getPi()
				.saveUiState({ thinkingLevel: level })
				.catch((error) => console.error("ui-state 持久化失败", error));
		},
		sync: () => (live ? getPi().setThinkingLevel(activeSessionId, level) : Promise.resolve()),
		revert: () => {
			set((state) => ({
				thinkingLevel: previousLevel,
				sessions: state.sessions.map((s) =>
					s.sessionId === activeSessionId
						? { ...s, thinkingLevel: previousSession?.thinkingLevel ?? null }
						: s,
				),
			}));
			getPi()
				.saveUiState({ thinkingLevel: previousLevel })
				.catch((e) => console.error("ui-state 回滚持久化失败", e));
		},
		onError: (error) => {
			console.error("切换思考深度失败", error);
			pushToast("warning", "toast.thinkingSwitchFailed", errText(error));
		},
	});
}

export function createSessionModelActions(
	set: SetState,
	get: () => ModelSelectionState,
	isDraft: (sessionId: string | null | undefined) => boolean,
	selectActive: (state: ModelSelectionState) => SessionMeta | undefined,
) {
	const deps: ModelActionDeps = { set, get, isDraft, selectActive };
	return {
		loadModels: () => runLoadModels(deps),
		setCurrentModel: (provider: string, modelId: string) => runSetCurrentModel(deps, provider, modelId),
		setThinkingLevel: (level: string) => runSetThinkingLevel(deps, level),
	};
}
