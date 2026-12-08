import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	windows: new Set<unknown>(),
	updateResearchSkills: vi.fn(async () => undefined),
	checkResearchSkillUpdates: vi.fn(async () => undefined),
	getResearchSkillStatus: vi.fn(() => ({ phase: "idle" as const, packs: [] })),
	upgradeHomebrewShell: vi.fn(async () => ({
		ok: true,
		updated: true,
		needsRestart: true,
		message: "壳体已通过 Homebrew 升级完成，重启应用即可生效",
	})),
	markShellRestartPending: vi.fn(),
}));

vi.mock("electron", () => ({
	app: {
		getName: () => "Drone",
		getVersion: () => "0.35.0",
		getPath: () => "/tmp",
		getLoginItemSettings: () => ({ wasOpenedAtLogin: false }),
		isPackaged: false,
		setBadgeCount: vi.fn(),
		relaunch: vi.fn(),
		exit: vi.fn(),
	},
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			mocks.handlers.set(channel, handler),
		removeHandler: (channel: string) => mocks.handlers.delete(channel),
	},
	BrowserWindow: {
		fromWebContents: (sender: unknown) => (mocks.windows.has(sender) ? {} : null),
		getAllWindows: () => [],
	},
	ClipboardItem: class ClipboardItem {
		constructor(public readonly items: Record<string, unknown>) {}
	},
	clipboard: { clear: vi.fn(), write: vi.fn(async () => undefined), writeText: vi.fn(async () => undefined) },
	dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
	nativeImage: { createFromDataURL: vi.fn() },
	nativeTheme: { themeSource: "system" },
	shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn(), trashItem: vi.fn() },
}));

vi.mock("../updater", () => ({
	checkForUpdates: vi.fn(),
	downloadUpdate: vi.fn(),
	installUpdate: vi.fn(),
	markShellRestartPending: mocks.markShellRestartPending,
	syncAutoRestartCoreUpdate: vi.fn(),
}));

vi.mock("../core-update/homebrew-upgrade", () => ({
	upgradeHomebrewShell: mocks.upgradeHomebrewShell,
}));

vi.mock("../research-skill-updater", () => ({
	getResearchSkillStatus: mocks.getResearchSkillStatus,
	checkResearchSkillUpdates: mocks.checkResearchSkillUpdates,
	updateResearchSkills: mocks.updateResearchSkills,
	restartForResearchSkills: vi.fn(),
}));

import { AppContract, channelOf, SettingsContract } from "@drone/shared";
import { registerAppIpc } from "./app";
import { registerSettingsIpc } from "./settings";

function makeMainFrameEvent() {
	const mainFrame = {};
	const sender = { mainFrame };
	mocks.windows.add(sender);
	return { sender, senderFrame: mainFrame };
}

function setupGuardedSettings() {
	const setSearchModel = vi.fn(async (ref: string | null) => ref);
	const setTranslationModel = vi.fn(async (ref: string | null) => ref);
	const translateLiteratureSelection = vi.fn(async () => ({
		translation: "译文",
		terms: [],
		modelUsed: "deepseek/deepseek-chat",
	}));
	const saveApiKey = vi.fn(async () => undefined);
	const setProviderModelOverride = vi.fn(async () => undefined);
	const syncProviderModels = vi.fn(async () => ({ synced: 3, total: 3 }));
	const noop = vi.fn(async () => undefined);
	registerSettingsIpc({
		translateLiteratureSelection,
		settings: {
			listProviders: vi.fn(async () => []),
			saveApiKey,
			removeCredential: noop,
			addCustomProvider: noop,
			updateCustomProvider: noop,
			removeCustomProvider: noop,
			setProviderBaseUrl: noop,
			setProviderModelOverride,
			syncProviderModels,
			testProvider: vi.fn(async () => ({ ok: true })),
		} as never,
		models: {
			getPrefs: vi.fn(async () => ({ hidden: {}, subagents: {} })),
			setModelHidden: noop,
			setModelsHidden: noop,
			setSubagentModel: noop,
			setSubagentThinking: noop,
			setBackgroundReviewerModel: noop,
			getSummaryModel: vi.fn(async () => null),
			setSummaryModel: vi.fn(async () => null),
			getSearchModel: vi.fn(async () => null),
			setSearchModel,
			getTranslationModel: vi.fn(async () => null),
			setTranslationModel,
		} as never,
		login: { startLogin: noop, cancel: noop, respond: noop } as never,
		subagents: { listAvailable: vi.fn(async () => []) } as never,
	});
	return {
		setSearchModel,
		setTranslationModel,
		translateLiteratureSelection,
		saveApiKey,
		setProviderModelOverride,
		syncProviderModels,
	};
}

describe("Settings & App IPC main-frame protection", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
		mocks.updateResearchSkills.mockClear();
		mocks.checkResearchSkillUpdates.mockClear();
	});

	it("rejects setSearchModel, setTranslationModel, translateLiteratureSelection and saveApiKey from non-main frames while allowing main frame", async () => {
		const { setSearchModel, setTranslationModel, translateLiteratureSelection, saveApiKey } =
			setupGuardedSettings();

		const main = makeMainFrameEvent();
		const subframe = { sender: main.sender, senderFrame: {} };
		const setSearchHandler = mocks.handlers.get(channelOf(SettingsContract, "setSearchModel"));
		const setTranslationHandler = mocks.handlers.get(channelOf(SettingsContract, "setTranslationModel"));
		const translateHandler = mocks.handlers.get(channelOf(SettingsContract, "translateLiteratureSelection"));
		const saveKeyHandler = mocks.handlers.get(channelOf(SettingsContract, "saveApiKey"));

		await expect(setSearchHandler?.(subframe, "deepseek/deepseek-chat")).rejects.toThrow(/main frame/);
		await expect(setTranslationHandler?.(subframe, "deepseek/deepseek-chat")).rejects.toThrow(/main frame/);
		await expect(
			translateHandler?.(subframe, { text: "TOX drives exhaustion", mode: "translate" }),
		).rejects.toThrow(/main frame/);
		await expect(saveKeyHandler?.({ sender: {} }, "openai", "sk-test")).rejects.toThrow(/main frame/);
		expect(setSearchModel).not.toHaveBeenCalled();
		expect(setTranslationModel).not.toHaveBeenCalled();
		expect(translateLiteratureSelection).not.toHaveBeenCalled();
		expect(saveApiKey).not.toHaveBeenCalled();

		await expect(setSearchHandler?.(main, "deepseek/deepseek-chat")).resolves.toBe("deepseek/deepseek-chat");
		await expect(setTranslationHandler?.(main, "anthropic/claude-haiku")).resolves.toBe(
			"anthropic/claude-haiku",
		);
		await expect(
			translateHandler?.(main, { text: "TOX drives exhaustion", mode: "translate" }),
		).resolves.toMatchObject({ translation: "译文" });
		expect(setSearchModel).toHaveBeenCalledWith("deepseek/deepseek-chat");
		expect(setTranslationModel).toHaveBeenCalledWith("anthropic/claude-haiku");
		expect(translateLiteratureSelection).toHaveBeenCalledTimes(1);
	});

	it("guards setProviderModelOverride to the main frame and validates its payload", async () => {
		const { setProviderModelOverride } = setupGuardedSettings();
		const main = makeMainFrameEvent();
		const handler = mocks.handlers.get(channelOf(SettingsContract, "setProviderModelOverride"));
		const input = { providerId: "openai", modelId: "gpt-5", imageInput: true, contextWindow: 200_000 };
		await expect(handler?.({ sender: main.sender, senderFrame: {} }, input)).rejects.toThrow(/main frame/);
		expect(setProviderModelOverride).not.toHaveBeenCalled();
		await expect(handler?.(main, { ...input, contextWindow: 10 })).resolves.toMatchObject({
			code: "invalid_arguments",
		});
		expect(setProviderModelOverride).not.toHaveBeenCalled();
		await handler?.(main, input);
		expect(setProviderModelOverride).toHaveBeenCalledWith(input);
	});

	it("rejects updateResearchSkills from non-main frames while allowing main frame and read-only status", async () => {
		registerAppIpc();
		const main = makeMainFrameEvent();
		const subframe = { sender: main.sender, senderFrame: {} };

		const updateHandler = mocks.handlers.get(channelOf(AppContract, "updateResearchSkills"));
		const statusHandler = mocks.handlers.get(channelOf(AppContract, "getResearchSkillStatus"));
		expect(updateHandler).toBeDefined();
		expect(statusHandler).toBeDefined();

		await expect(updateHandler?.(subframe)).rejects.toThrow(/main frame/);
		expect(mocks.updateResearchSkills).not.toHaveBeenCalled();

		// Read-only status remains readable; main frame can trigger update.
		await expect(statusHandler?.(subframe)).resolves.toEqual({ phase: "idle", packs: [] });
		await updateHandler?.(main);
		expect(mocks.updateResearchSkills).toHaveBeenCalledTimes(1);
	});
});

describe("Homebrew shell upgrade IPC main-frame protection", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
		mocks.upgradeHomebrewShell.mockClear();
		mocks.markShellRestartPending.mockClear();
	});

	it("guards upgradeHomebrewShell to the main frame and marks shell restart pending on upgrade", async () => {
		registerAppIpc();
		const main = makeMainFrameEvent();
		const subframe = { sender: main.sender, senderFrame: {} };

		const upgradeHandler = mocks.handlers.get(channelOf(AppContract, "upgradeHomebrewShell"));
		expect(upgradeHandler).toBeDefined();

		await expect(upgradeHandler?.(subframe)).rejects.toThrow(/main frame/);
		expect(mocks.upgradeHomebrewShell).not.toHaveBeenCalled();

		const result = await upgradeHandler?.(main);
		expect(result).toMatchObject({ ok: true, updated: true, needsRestart: true });
		expect(mocks.upgradeHomebrewShell).toHaveBeenCalledTimes(1);
		expect(mocks.markShellRestartPending).toHaveBeenCalledTimes(1);
	});
});

describe("Antigravity runtime IPC main-frame protection", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("rejects updateAntigravityRuntime from non-main frames", async () => {
		registerSettingsIpc({
			settings: {} as never,
			models: {} as never,
			login: {} as never,
			subagents: {} as never,
		});
		const main = makeMainFrameEvent();
		const subframe = { sender: main.sender, senderFrame: {} };
		const updateAgyHandler = mocks.handlers.get(channelOf(SettingsContract, "updateAntigravityRuntime"));
		expect(updateAgyHandler).toBeDefined();
		await expect(updateAgyHandler?.(subframe)).rejects.toThrow(/main frame/);
	});

	it("guards syncProviderModels to the main frame and validates its payload", async () => {
		const { syncProviderModels } = setupGuardedSettings();
		const main = makeMainFrameEvent();
		const handler = mocks.handlers.get(channelOf(SettingsContract, "syncProviderModels"));
		const input = { providerId: "relay", baseUrl: "https://relay.example/v1", apiKey: "sk-1" };
		await expect(handler?.({ sender: main.sender, senderFrame: {} }, input)).rejects.toThrow(/main frame/);
		expect(syncProviderModels).not.toHaveBeenCalled();
		await expect(handler?.(main, { providerId: "" })).resolves.toMatchObject({ code: "invalid_arguments" });
		expect(syncProviderModels).not.toHaveBeenCalled();
		await expect(handler?.(main, input)).resolves.toEqual({ synced: 3, total: 3 });
		expect(syncProviderModels).toHaveBeenCalledWith(input);
	});
});

describe("saveKnowledgeVaultConfig security & atomic persistence", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("validates main-frame, directory paths, and corruption-safe concurrent writes", async () => {
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		const workDir = await mkdtemp(join(tmpdir(), "drone-app-vault-"));
		const agentDir = join(workDir, "agent");
		const vaultA = join(workDir, "vault-a");
		const vaultB = join(workDir, "vault-b");
		const regularFile = join(workDir, "not-a-dir.txt");
		await mkdir(agentDir, { recursive: true });
		await mkdir(vaultA, { recursive: true });
		await mkdir(vaultB, { recursive: true });
		await writeFile(regularFile, "plain", "utf8");
		process.env.PI_CODING_AGENT_DIR = agentDir;

		try {
			registerAppIpc();
			const main = makeMainFrameEvent();
			const subframe = { sender: main.sender, senderFrame: {} };
			const saveHandler = mocks.handlers.get(channelOf(AppContract, "saveKnowledgeVaultConfig"));
			const getHandler = mocks.handlers.get(channelOf(AppContract, "getKnowledgeVaultConfig"));
			expect(saveHandler).toBeDefined();
			expect(getHandler).toBeDefined();

			await expect(saveHandler?.(subframe, { vault: vaultA, enabled: true })).rejects.toThrow(/main frame/);
			await expect(saveHandler?.(main, { vault: "relative/vault", enabled: true })).rejects.toThrow();
			await expect(saveHandler?.(main, { vault: `${vaultA}\0`, enabled: true })).rejects.toThrow();
			await expect(saveHandler?.(main, { vault: regularFile, enabled: true })).rejects.toThrow(/directory/);
			await expect(saveHandler?.(main, { vault: join(workDir, "missing"), enabled: true })).rejects.toThrow();
			await expect(saveHandler?.(main, { vault: null, enabled: true })).rejects.toThrow(/required/);

			const settingsPath = join(agentDir, "settings.json");
			await writeFile(settingsPath, "{broken-json", "utf8");
			await expect(saveHandler?.(main, { vault: vaultA, enabled: true })).rejects.toThrow();
			expect(await readFile(settingsPath, "utf8")).toBe("{broken-json");

			await writeFile(
				settingsPath,
				JSON.stringify({ packages: ["npm:@gyoungwe/knowledge"], providers: { anthropic: { ok: true } } }),
				"utf8",
			);
			await Promise.all([
				saveHandler?.(main, { vault: vaultA, enabled: true }),
				saveHandler?.(main, { vault: vaultB, enabled: true, contactEmail: "lab@university.edu" }),
			]);
			const realVaultB = await realpath(vaultB);
			const saved = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
			expect(saved.packages).toEqual(["npm:@gyoungwe/knowledge"]);
			expect(saved.providers).toEqual({ anthropic: { ok: true } });
			expect(saved["pi-knowledge"]).toEqual({ enabled: true, dir: realVaultB, vault: realVaultB });
			expect(saved["pi-research"]).toEqual({ contactEmail: "lab@university.edu" });
			expect((await readdir(agentDir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
			await expect(getHandler?.(main)).resolves.toMatchObject({
				vault: realVaultB,
				enabled: true,
				contactEmail: "lab@university.edu",
			});
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			await rm(workDir, { recursive: true, force: true });
		}
	});
});

describe("saveKnowledgeVaultConfig research contactEmail guards", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("rejects invalid contactEmail and clears pi-research section when emptied", async () => {
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		const workDir = await mkdtemp(join(tmpdir(), "drone-app-email-"));
		const agentDir = join(workDir, "agent");
		const vault = join(workDir, "vault");
		await mkdir(agentDir, { recursive: true });
		await mkdir(vault, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			registerAppIpc();
			const main = makeMainFrameEvent();
			const saveHandler = mocks.handlers.get(channelOf(AppContract, "saveKnowledgeVaultConfig"));
			await expect(
				saveHandler?.(main, { vault, enabled: true, contactEmail: "not-an-email" }),
			).rejects.toThrow(/valid email/i);
			await saveHandler?.(main, { vault, enabled: true, contactEmail: "oa@lab.edu" });
			await saveHandler?.(main, { vault: null, enabled: false, contactEmail: "" });
			const cleared = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as Record<
				string,
				unknown
			>;
			expect(cleared["pi-knowledge"]).toEqual({ enabled: false });
			expect(cleared["pi-research"]).toBeUndefined();
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			await rm(workDir, { recursive: true, force: true });
		}
	});
});
