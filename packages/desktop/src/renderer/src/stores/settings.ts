import type {
	CustomProviderInput,
	CustomProviderUpdateInput,
	LoadedExtension,
	LoadedSkill,
	ModelPrefs,
	ProviderInfo,
	ProviderModelOverrideInput,
	ProviderTestResult,
	SubagentInfo,
	SubagentThinkingLevel,
	SyncProviderModelsInput,
	SyncProviderModelsResult,
} from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { optimisticUpdate } from "../lib/optimistic";
import { isDraftSessionId, useSessionsStore } from "./sessions";
import { loadDraftSkills } from "./settings-resources";
import { useUiStore } from "./ui";

export { skillsFromSlashCommands } from "./settings-resources";

export type SettingsCategory =
	| "general"
	| "permissions"
	| "appearance"
	| "models"
	| "plugins"
	| "skills"
	| "mcp"
	| "knowledge"
	| "zotero"
	| "extensions"
	| "uiPlugins"
	| "workflows"
	| "compute"
	| "about"
	| `plugin:${string}`;

export type CheckPhase = "idle" | "testing" | "ok" | "fail";

export function checkPhase(result: ProviderTestResult | "testing" | undefined): CheckPhase {
	if (result === "testing") return "testing";
	if (!result) return "idle";
	return result.ok ? "ok" : "fail";
}

interface SettingsStore {
	/** 面板是否打开 */
	open: boolean;
	/** 当前设置分类（/settings 命令可定位到指定面板） */
	category: SettingsCategory;
	providers: ProviderInfo[];
	/** 用户级模型可见性与子代理模型覆盖（null = 未加载） */
	modelPrefs: ModelPrefs | null;
	subagents: SubagentInfo[];
	loading: boolean;
	/** 内置权限门控已被手改 permissions.json 关闭 */
	permissionGateOff: boolean | null;
	/** 当前活跃会话已加载的 skills（null = 未加载/无会话） */
	skills: LoadedSkill[] | null;
	extensions: LoadedExtension[] | null;
	/** providerId → 测试结果（"testing" 表示进行中） */
	testResults: Record<string, ProviderTestResult | "testing">;
	/** providerId → 最近一次连通检测往返耗时（ms） */
	testLatency: Record<string, number>;
	error: string | null;
	setOpen: (open: boolean) => void;
	/** 打开并（可选）定位到指定分类 */
	openWith: (category?: SettingsCategory) => void;
	setCategory: (category: SettingsCategory) => void;
	refresh: () => Promise<void>;
	refreshSessionResources: (sessionId: string) => Promise<void>;
	saveKey: (providerId: string, key: string) => Promise<void>;
	removeCredential: (providerId: string) => Promise<void>;
	addCustom: (input: CustomProviderInput) => Promise<void>;
	updateCustom: (input: CustomProviderUpdateInput) => Promise<void>;
	removeCustom: (providerId: string) => Promise<void>;
	/** 内置 provider 的可选 baseUrl 覆写（留空 = 清除覆写回官方） */
	setProviderBaseUrl: (providerId: string, baseUrl: string, apiKey?: string) => Promise<void>;
	test: (providerId: string) => Promise<void>;
	/** 单模型属性覆写（图片输入 / 上下文窗口）；写盘后刷新 provider 列表与模型选择器 */
	setModelOverride: (input: ProviderModelOverrideInput) => Promise<void>;
	/** 同步上游模型列表并落盘刷新 */
	syncProviderModels: (input: SyncProviderModelsInput) => Promise<SyncProviderModelsResult>;
	setModelHidden: (provider: string, modelId: string, hidden: boolean) => Promise<void>;
	setModelsHidden: (provider: string, modelIds: string[], hidden: boolean) => Promise<void>;
	setSubagentModel: (agent: string, modelRef: string | null) => Promise<void>;
	setSubagentThinking: (agent: string, level: SubagentThinkingLevel | null) => Promise<void>;
}

const emptyModelPrefs = (): ModelPrefs => ({
	hiddenModels: {},
	subagentModels: {},
	subagentThinking: {},
	backgroundReviewerModel: false,
});

export const useSettingsStore = create<SettingsStore>((set, get) => {
	let resourceRequest = 0;
	const afterMutation = async () => {
		await get().refresh();
		await useSessionsStore.getState().loadModels();
	};

	return {
		open: false,
		category: "models",
		providers: [],
		modelPrefs: null,
		subagents: [],
		loading: false,
		permissionGateOff: null,
		skills: null,
		extensions: null,
		testResults: {},
		testLatency: {},
		error: null,

		setOpen: (open) => {
			set({ open, testResults: {}, testLatency: {}, error: null });
			if (open) void get().refresh();
		},

		openWith: (category) => {
			const capabilityDrawer =
				category === "skills" ||
				category === "mcp" ||
				category === "extensions" ||
				category === "uiPlugins" ||
				category === "zotero" ||
				category === "knowledge"
					? category
					: category === "workflows"
						? "skills"
						: null;
			if (capabilityDrawer) {
				useUiStore.getState().setCapabilityDrawer(capabilityDrawer);
				useUiStore.getState().setView(capabilityDrawer === "knowledge" ? "knowledge" : "skills");
				set({ open: false, testResults: {}, testLatency: {}, error: null });
				return;
			}
			if (category === "compute") {
				useUiStore.getState().setView("hosts");
				set({ open: false, testResults: {}, testLatency: {}, error: null });
				return;
			}
			set((state) => ({
				category: category ?? state.category,
				open: true,
				testResults: {},
				testLatency: {},
				error: null,
			}));
			void get().refresh();
		},

		setCategory: (category) => set({ category }),

		refreshSessionResources: async (sessionId) => {
			const active = () => useSessionsStore.getState().activeSessionId === sessionId;
			if (isDraftSessionId(sessionId) || !active()) return;
			const request = ++resourceRequest;
			try {
				const resources = await getPi().getLoadedResources(sessionId);
				if (request !== resourceRequest || !active()) return;
				set({ skills: resources.skills, extensions: resources.extensions });
			} catch (error) {
				if (request === resourceRequest && active())
					set({ error: error instanceof Error ? error.message : String(error) });
			}
		},

		refresh: async () => {
			set({ loading: true });
			void getPi()
				.getPermissionConfig()
				.then((permission) => set({ permissionGateOff: !permission.enabled }))
				.catch(() => {});
			try {
				const [providers, modelPrefs, subagents] = await Promise.all([
					getPi().listProviders(),
					getPi().getModelPrefs(),
					getPi().listSubagents(),
				]);
				set({ providers, modelPrefs, subagents, loading: false, error: null });
				const { activeSessionId, cwd } = useSessionsStore.getState();
				if (activeSessionId && !isDraftSessionId(activeSessionId)) {
					await get().refreshSessionResources(activeSessionId);
				} else {
					const request = ++resourceRequest;
					const skills = await loadDraftSkills(cwd ?? undefined);
					const current = useSessionsStore.getState();
					if (
						request === resourceRequest &&
						current.activeSessionId === activeSessionId &&
						current.cwd === cwd
					)
						set({ skills, extensions: [] });
				}
			} catch (error) {
				set({ loading: false, error: error instanceof Error ? error.message : String(error) });
			}
		},

		saveKey: async (providerId, key) => {
			try {
				await getPi().saveApiKey(providerId, key);
				await afterMutation();
			} catch (error) {
				set({ error: error instanceof Error ? error.message : String(error) });
			}
		},

		removeCredential: async (providerId) => {
			try {
				await getPi().removeCredential(providerId);
				await afterMutation();
			} catch (error) {
				set({ error: error instanceof Error ? error.message : String(error) });
			}
		},

		addCustom: async (input) => {
			try {
				await getPi().addCustomProvider(input);
				await afterMutation();
			} catch (error) {
				set({ error: error instanceof Error ? error.message : String(error) });
				throw error;
			}
		},

		updateCustom: async (input) => {
			try {
				await getPi().updateCustomProvider(input);
				await afterMutation();
			} catch (error) {
				set({ error: error instanceof Error ? error.message : String(error) });
				throw error;
			}
		},

		removeCustom: async (providerId) => {
			try {
				await getPi().removeCustomProvider(providerId);
				await afterMutation();
			} catch (error) {
				set({ error: error instanceof Error ? error.message : String(error) });
			}
		},

		setProviderBaseUrl: async (providerId, baseUrl, apiKey) => {
			try {
				await getPi().setProviderBaseUrl(providerId, baseUrl, apiKey);
				await afterMutation();
			} catch (error) {
				set({ error: error instanceof Error ? error.message : String(error) });
				throw error;
			}
		},

		setModelOverride: async (input) => {
			await getPi().setProviderModelOverride(input);
			await afterMutation();
		},

		syncProviderModels: async (input) => {
			const result = await getPi().syncProviderModels(input);
			await afterMutation();
			return result;
		},

		setModelHidden: async (provider, modelId, hidden) => {
			const previous = get().modelPrefs;
			const base = previous ?? emptyModelPrefs();
			const ids = new Set(base.hiddenModels[provider] ?? []);
			if (hidden) ids.add(modelId);
			else ids.delete(modelId);
			const hiddenModels = { ...base.hiddenModels };
			if (ids.size) hiddenModels[provider] = [...ids];
			else delete hiddenModels[provider];
			await optimisticUpdate({
				apply: () => set({ modelPrefs: { ...base, hiddenModels } }),
				sync: async () => {
					await getPi().setModelHidden(provider, modelId, hidden);
					await useSessionsStore.getState().loadModels();
				},
				revert: async () => {
					const modelPrefs = await getPi()
						.getModelPrefs()
						.catch(() => previous);
					set({ modelPrefs });
				},
				onError: (error) => set({ error: error instanceof Error ? error.message : String(error) }),
			});
		},

		setModelsHidden: async (provider, modelIds, hidden) => {
			const previous = get().modelPrefs;
			const base = previous ?? emptyModelPrefs();
			const hiddenSet = new Set(base.hiddenModels[provider] ?? []);
			for (const id of modelIds) {
				if (hidden) hiddenSet.add(id);
				else hiddenSet.delete(id);
			}
			const hiddenModels = { ...base.hiddenModels };
			if (hiddenSet.size) hiddenModels[provider] = [...hiddenSet];
			else delete hiddenModels[provider];
			await optimisticUpdate({
				apply: () => set({ modelPrefs: { ...base, hiddenModels } }),
				sync: async () => {
					await getPi().setModelsHidden(provider, modelIds, hidden);
					await useSessionsStore.getState().loadModels();
				},
				revert: async () => {
					const modelPrefs = await getPi()
						.getModelPrefs()
						.catch(() => previous);
					set({ modelPrefs });
				},
				onError: (error) => set({ error: error instanceof Error ? error.message : String(error) }),
			});
		},

		setSubagentModel: async (agent, modelRef) => {
			const previous = get().modelPrefs;
			try {
				const modelPrefs = await getPi().setSubagentModel(agent, modelRef);
				set({ modelPrefs });
			} catch (error) {
				set({ modelPrefs: previous, error: error instanceof Error ? error.message : String(error) });
			}
		},

		setSubagentThinking: async (agent, level) => {
			const previous = get().modelPrefs;
			try {
				const modelPrefs = await getPi().setSubagentThinking(agent, level);
				set({ modelPrefs });
			} catch (error) {
				set({ modelPrefs: previous, error: error instanceof Error ? error.message : String(error) });
			}
		},

		test: async (providerId) => {
			set((state) => ({ testResults: { ...state.testResults, [providerId]: "testing" } }));
			try {
				const result = await getPi().testProvider(providerId);
				set((state) => ({ testResults: { ...state.testResults, [providerId]: result } }));
			} catch (error) {
				set((state) => ({
					testResults: {
						...state.testResults,
						[providerId]: { ok: false, error: error instanceof Error ? error.message : String(error) },
					},
				}));
			}
		},
	};
});

/** 连通检测：复用 useSettingsStore.test 并记录往返耗时（ms）。 */
export async function checkProvider(
	providerId: string,
	now: () => number = () => performance.now(),
): Promise<void> {
	const start = now();
	await useSettingsStore.getState().test(providerId);
	const ms = Math.round(now() - start);
	useSettingsStore.setState((s) => ({ testLatency: { ...s.testLatency, [providerId]: ms } }));
}
