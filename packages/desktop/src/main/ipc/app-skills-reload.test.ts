import { AppContract, channelOf } from "@drone/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	windows: new Set<object>(),
	addSkillRepository: vi.fn(async () => ({
		id: "repo-1",
		name: "demo",
		kind: "git" as const,
		source: "https://github.com/org/demo",
		license: "MIT",
		skillCount: 2,
		addedAt: 1,
		updatedAt: 1,
	})),
	updateSkillRepository: vi.fn(async () => ({
		id: "repo-1",
		name: "demo",
		kind: "git" as const,
		source: "https://github.com/org/demo",
		license: "MIT",
		skillCount: 3,
		addedAt: 1,
		updatedAt: 2,
	})),
	removeSkillRepository: vi.fn(async () => undefined),
}));

vi.mock("electron", () => ({
	ipcMain: {
		handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
			mocks.handlers.set(channel, handler);
		}),
	},
	BrowserWindow: {
		fromWebContents: (sender: object) => (mocks.windows.has(sender) ? {} : null),
	},
	app: {
		isPackaged: false,
		getVersion: () => "0.0.0",
		getName: () => "Drone",
		getPath: () => "/tmp",
		getLoginItemSettings: () => ({ wasOpenedAsHidden: false }),
	},
	ClipboardItem: class {},
	clipboard: { clear: vi.fn(), write: vi.fn() },
	dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
	nativeImage: { createFromDataURL: vi.fn() },
	nativeTheme: { themeSource: "system" },
	shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn(), trashItem: vi.fn() },
}));

vi.mock("../updater", () => ({
	checkForUpdates: vi.fn(),
	downloadUpdate: vi.fn(),
	installUpdate: vi.fn(),
	markShellRestartPending: vi.fn(),
	syncAutoRestartCoreUpdate: vi.fn(),
}));

vi.mock("../skill-repositories", () => ({
	addSkillRepository: mocks.addSkillRepository,
	checkSkillRepository: vi.fn(),
	listSkillRepositories: vi.fn(async () => []),
	removeSkillRepository: mocks.removeSkillRepository,
	updateSkillRepository: mocks.updateSkillRepository,
}));

import { registerAppIpc } from "./app";

function appHandler(method: keyof typeof AppContract.methods) {
	const handler = mocks.handlers.get(channelOf(AppContract, method));
	if (!handler) throw new Error(`Missing handler for ${String(method)}`);
	return handler;
}

describe("registerAppIpc skill repository hot reload", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
		mocks.addSkillRepository.mockClear();
		mocks.updateSkillRepository.mockClear();
		mocks.removeSkillRepository.mockClear();
	});

	it("invokes onSkillsChanged after addSkillRepository, updateSkillRepository, and removeSkillRepository", async () => {
		const onSkillsChanged = vi.fn(async () => undefined);
		registerAppIpc(undefined, onSkillsChanged);

		const mainFrame = {};
		const mainSender = { mainFrame };
		mocks.windows.add(mainSender);
		const mainEvent = { sender: mainSender, senderFrame: mainFrame };

		await appHandler("addSkillRepository")(mainEvent, {
			kind: "git",
			source: "https://github.com/org/demo",
			license: "MIT",
		});
		await appHandler("updateSkillRepository")(mainEvent, "repo-1");
		await appHandler("removeSkillRepository")(mainEvent, "repo-1");

		expect(mocks.addSkillRepository).toHaveBeenCalledTimes(1);
		expect(mocks.updateSkillRepository).toHaveBeenCalledTimes(1);
		expect(mocks.removeSkillRepository).toHaveBeenCalledTimes(1);
		expect(onSkillsChanged).toHaveBeenCalledTimes(3);
	});
});
