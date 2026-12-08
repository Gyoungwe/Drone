import type {
	LoadedExtension,
	LoadedSkill,
	ModelPrefs,
	ProviderInfo,
	ProviderTestResult,
	SubagentInfo,
} from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { formatErrorMessage } from "../lib/format";
import { isDraftSessionId, useSessionsStore } from "./sessions";
import { createSettingsProviderActions, type SettingsProviderActions } from "./settings-providers";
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

interface SettingsStore extends SettingsProviderActions {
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
}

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
				if (request === resourceRequest && active()) set({ error: formatErrorMessage(error) });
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
				set({ loading: false, error: formatErrorMessage(error) });
			}
		},

		...createSettingsProviderActions(set, get, afterMutation),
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
