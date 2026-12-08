import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	senderToWindow: new Map<unknown, object>(),
	issueHtmlPreviewUrl: vi.fn(async (p: string) => `drone-html://tok/${p}`),
}));

vi.mock("electron", () => ({
	app: {
		getName: () => "Drone",
		getVersion: () => "0.39.0",
		getPath: () => "/tmp",
		getLoginItemSettings: () => ({ wasOpenedAtLogin: false }),
		isPackaged: false,
		setBadgeCount: vi.fn(),
	},
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			mocks.handlers.set(channel, handler),
		removeHandler: (channel: string) => mocks.handlers.delete(channel),
	},
	BrowserWindow: {
		fromWebContents: (sender: unknown) => mocks.senderToWindow.get(sender) ?? null,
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
	markShellRestartPending: vi.fn(),
	syncAutoRestartCoreUpdate: vi.fn(),
}));

vi.mock("../html-preview-protocol", () => ({
	issueHtmlPreviewUrl: mocks.issueHtmlPreviewUrl,
}));

import { AppContract, channelOf } from "@drone/shared";
import { markHelperWindow } from "../window";
import { registerAppIpc } from "./app";
import { assertMainFrame, createMobileCallerEvent } from "./caller-guard";

describe("caller-guard helper-window rejection & app:htmlPreviewUrl main-frame guard", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.senderToWindow.clear();
		mocks.issueHtmlPreviewUrl.mockClear();
	});

	it("rejects hidden helper windows in assertMainFrame even when called from their mainFrame", () => {
		const mainFrame = {};
		const helperSender = { mainFrame };
		const helperWin = { id: "pdf-helper" };
		markHelperWindow(helperWin);
		mocks.senderToWindow.set(helperSender, helperWin);

		expect(() =>
			assertMainFrame({ sender: helperSender, senderFrame: mainFrame }, "App", "openExternal"),
		).toThrow(/requires main frame/);

		const normalSender = { mainFrame };
		const normalWin = { id: "main-win" };
		mocks.senderToWindow.set(normalSender, normalWin);
		expect(() =>
			assertMainFrame({ sender: normalSender, senderFrame: mainFrame }, "App", "openExternal"),
		).not.toThrow();
		expect(() => assertMainFrame(createMobileCallerEvent(1), "App", "openExternal")).not.toThrow();
	});

	it("guards app:htmlPreviewUrl against subframes and helper windows", async () => {
		registerAppIpc();
		const handler = mocks.handlers.get(channelOf(AppContract, "htmlPreviewUrl"));
		if (!handler) throw new Error("Missing app:htmlPreviewUrl handler");

		const mainFrame = {};
		const mainSender = { mainFrame };
		mocks.senderToWindow.set(mainSender, { id: "main" });

		const helperSender = { mainFrame };
		const helperWin = { id: "helper" };
		markHelperWindow(helperWin);
		mocks.senderToWindow.set(helperSender, helperWin);

		await expect(handler({ sender: mainSender, senderFrame: {} }, "/tmp/report.html")).rejects.toThrow(
			/requires main frame/,
		);
		await expect(
			handler({ sender: helperSender, senderFrame: mainFrame }, "/tmp/report.html"),
		).rejects.toThrow(/requires main frame/);
		expect(mocks.issueHtmlPreviewUrl).not.toHaveBeenCalled();

		const url = await handler({ sender: mainSender, senderFrame: mainFrame }, "/tmp/report.html");
		expect(url).toBe(`drone-html://tok/${resolve("/tmp/report.html")}`);
		expect(mocks.issueHtmlPreviewUrl).toHaveBeenCalledTimes(1);

		const brewHandler = mocks.handlers.get(channelOf(AppContract, "upgradeHomebrewShell"));
		if (!brewHandler) throw new Error("Missing app:upgradeHomebrewShell handler");
		await expect(brewHandler({ sender: helperSender, senderFrame: mainFrame })).rejects.toThrow(
			/requires main frame/,
		);
	});
});
