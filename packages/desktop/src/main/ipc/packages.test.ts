import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	windows: new Set<unknown>(),
	updateInstalledSkill: vi.fn(async () => ({
		name: "archify",
		repository: "https://github.com/tt-a1i/archify",
		updatedFiles: 2,
	})),
}));

vi.mock("../skill-updater", () => ({
	updateInstalledSkill: mocks.updateInstalledSkill,
}));

vi.mock("electron", () => ({
	BrowserWindow: {
		fromWebContents: (sender: unknown) => (mocks.windows.has(sender) ? {} : null),
	},
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			mocks.handlers.set(channel, handler),
		removeHandler: vi.fn(),
	},
}));

import { channelOf, type PackageLifecycleReceipt, PackagesContract } from "@drone/shared";
import { registerPackagesIpc } from "./packages";

function packageHandler(method: keyof typeof PackagesContract.methods) {
	const channel = channelOf(PackagesContract, method);
	const handler = mocks.handlers.get(channel);
	if (!handler) throw new Error(`No handler registered for ${channel}`);
	return handler;
}

const receipt = (operation: PackageLifecycleReceipt["operation"]): PackageLifecycleReceipt => ({
	operation,
	packageName: "@gyoungwe/desktop-ui-pack",
	source: "npm:@gyoungwe/desktop-ui-pack",
	scope: "user",
	status: "succeeded",
	effect: "current-session",
	events: [],
});

function packageServiceMock() {
	return {
		searchPackages: vi.fn(async () => ({ packages: [], total: 0, page: 1, pageSize: 50 })),
		installPackage: vi.fn(async () => receipt("install")),
		updatePackage: vi.fn(async () => receipt("update")),
		rollbackPackage: vi.fn(async () => receipt("rollback")),
		removePackage: vi.fn(async () => receipt("remove")),
		listConfiguredPackages: vi.fn(async () => []),
	};
}

describe("registerPackagesIpc", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("routes package operations through the explicit host service", async () => {
		const service = packageServiceMock();
		registerPackagesIpc({ packages: service });

		expect([...mocks.handlers.keys()]).toEqual(
			Object.keys(PackagesContract.methods).map((method) => channelOf(PackagesContract, method)),
		);
		expect(await packageHandler("listConfiguredPackages")({})).toEqual([]);
		expect(service.listConfiguredPackages).toHaveBeenCalledOnce();
	});

	it("refreshes the UI plugin manager after package changes", async () => {
		const changed = vi.fn();
		const service = packageServiceMock();
		registerPackagesIpc({ packages: service }, changed);
		const mainFrame = {};
		const mainSender = { mainFrame };
		mocks.windows.add(mainSender);
		const mainEvent = { sender: mainSender, senderFrame: mainFrame };
		await packageHandler("installPackage")(mainEvent, "@gyoungwe/desktop-ui-pack", "0.2.0");
		expect(service.installPackage).toHaveBeenCalledWith("@gyoungwe/desktop-ui-pack", "0.2.0");
		await packageHandler("updatePackage")(mainEvent, "@gyoungwe/desktop-ui-pack");
		await packageHandler("rollbackPackage")(mainEvent, "@gyoungwe/desktop-ui-pack", "0.1.0");
		await packageHandler("removePackage")(mainEvent, "npm:@gyoungwe/desktop-ui-pack", "user");
		expect(changed).toHaveBeenCalledTimes(4);
	});

	it("notifies the renderer when an update fails before any worker drain", async () => {
		const failed: PackageLifecycleReceipt = {
			...receipt("update"),
			status: "failed",
			events: [{ type: "failed", at: 1 }],
		};
		const service = packageServiceMock();
		service.updatePackage.mockResolvedValue(failed);
		const changed = vi.fn();
		registerPackagesIpc({ packages: service }, changed);
		const mainFrame = {};
		const mainSender = { mainFrame };
		mocks.windows.add(mainSender);
		const mainEvent = { sender: mainSender, senderFrame: mainFrame };
		await expect(packageHandler("updatePackage")(mainEvent, failed.packageName)).resolves.toEqual(failed);
		expect(changed).toHaveBeenCalledExactlyOnceWith(failed);
	});
});

describe("registerPackagesIpc main-frame guard", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("guards updateInstalledSkill behind the main renderer frame and notifies reload callback", async () => {
		mocks.updateInstalledSkill.mockClear();
		const service = packageServiceMock();
		const onChanged = vi.fn(async () => undefined);
		registerPackagesIpc({ packages: service }, onChanged);
		const handler = packageHandler("updateInstalledSkill");
		const input = {
			name: "archify",
			skillPath: "/Users/u/.agents/skills/archify/SKILL.md",
			repoUrl: "https://github.com/tt-a1i/archify",
		};
		const mainFrame = {};
		const mainSender = { mainFrame };
		mocks.windows.add(mainSender);
		const childEvent = { sender: mainSender, senderFrame: {} };
		await expect(handler(childEvent, input)).rejects.toThrow(/main renderer frame/);
		const webviewMainFrame = {};
		const webviewEvent = { sender: { mainFrame: webviewMainFrame }, senderFrame: webviewMainFrame };
		await expect(handler(webviewEvent, input)).rejects.toThrow(/main renderer frame/);
		expect(mocks.updateInstalledSkill).not.toHaveBeenCalled();
		expect(onChanged).not.toHaveBeenCalled();

		const mainEvent = { sender: mainSender, senderFrame: mainFrame };
		await expect(handler(mainEvent, input)).resolves.toEqual({
			name: "archify",
			repository: "https://github.com/tt-a1i/archify",
			updatedFiles: 2,
		});
		expect(mocks.updateInstalledSkill).toHaveBeenCalledExactlyOnceWith(input);
		expect(onChanged).toHaveBeenCalledTimes(1);
	});
});
