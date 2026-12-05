import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	windows: new Set<unknown>(),
	updateResearchSkills: vi.fn(async () => undefined),
	checkResearchSkillUpdates: vi.fn(async () => undefined),
	getResearchSkillStatus: vi.fn(() => ({ phase: "idle" as const, packs: [] })),
}));

vi.mock("electron", () => ({
	app: {
		getName: () => "Drone",
		getVersion: () => "0.35.0",
		getPath: () => "/tmp",
		getLoginItemSettings: () => ({ wasOpenedAsHidden: false }),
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
	clipboard: { clear: vi.fn(), writeText: vi.fn(), writeBuffer: vi.fn() },
	dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
	nativeImage: { createFromDataURL: vi.fn() },
	nativeTheme: { themeSource: "system" },
	shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn(), trashItem: vi.fn() },
}));

vi.mock("../updater", () => ({
	checkForUpdates: vi.fn(),
	downloadUpdate: vi.fn(),
	installUpdate: vi.fn(),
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

describe("Settings & App IPC main-frame protection", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
		mocks.updateResearchSkills.mockClear();
		mocks.checkResearchSkillUpdates.mockClear();
	});

	it("rejects setSearchModel and saveApiKey from non-main frames while allowing main frame", async () => {
		const setSearchModel = vi.fn(async (ref: string | null) => ref);
		const saveApiKey = vi.fn(async () => undefined);
		registerSettingsIpc({} as never, {
			settings: {
				listProviders: vi.fn(async () => []),
				saveApiKey,
				removeCredential: vi.fn(async () => undefined),
				addCustomProvider: vi.fn(async () => undefined),
				updateCustomProvider: vi.fn(async () => undefined),
				removeCustomProvider: vi.fn(async () => undefined),
				setProviderBaseUrl: vi.fn(async () => undefined),
				testProvider: vi.fn(async () => ({ ok: true })),
			} as never,
			models: {
				getPrefs: vi.fn(async () => ({ hidden: {}, subagents: {} })),
				setModelHidden: vi.fn(async () => undefined),
				setModelsHidden: vi.fn(async () => undefined),
				setSubagentModel: vi.fn(async () => undefined),
				setSubagentThinking: vi.fn(async () => undefined),
				setBackgroundReviewerModel: vi.fn(async () => undefined),
				getSummaryModel: vi.fn(async () => null),
				setSummaryModel: vi.fn(async () => null),
				getSearchModel: vi.fn(async () => null),
				setSearchModel,
			} as never,
			login: {
				startLogin: vi.fn(async () => undefined),
				cancel: vi.fn(async () => undefined),
				respond: vi.fn(async () => undefined),
			} as never,
			subagents: { listAvailable: vi.fn(async () => []) } as never,
		});

		const main = makeMainFrameEvent();
		const subframe = { sender: main.sender, senderFrame: {} };
		const setSearchHandler = mocks.handlers.get(channelOf(SettingsContract, "setSearchModel"));
		const saveKeyHandler = mocks.handlers.get(channelOf(SettingsContract, "saveApiKey"));
		expect(setSearchHandler).toBeDefined();
		expect(saveKeyHandler).toBeDefined();

		await expect(setSearchHandler?.(subframe, "deepseek/deepseek-chat")).rejects.toThrow(/main frame/);
		await expect(saveKeyHandler?.({ sender: {} }, "openai", "sk-test")).rejects.toThrow(/main frame/);
		expect(setSearchModel).not.toHaveBeenCalled();
		expect(saveApiKey).not.toHaveBeenCalled();

		await expect(setSearchHandler?.(main, "deepseek/deepseek-chat")).resolves.toBe("deepseek/deepseek-chat");
		expect(setSearchModel).toHaveBeenCalledWith("deepseek/deepseek-chat");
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

describe("Antigravity runtime IPC main-frame protection", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("rejects updateAntigravityRuntime from non-main frames", async () => {
		registerSettingsIpc({} as never, {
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
});
