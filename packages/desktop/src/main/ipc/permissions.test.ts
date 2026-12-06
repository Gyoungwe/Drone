import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	windows: new Set<unknown>(),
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

import { channelOf, PermissionsContract } from "@drone/shared";
import { registerPermissionSettingsIpc } from "./permissions";

function permissionHandler(method: keyof typeof PermissionsContract.methods) {
	const channel = channelOf(PermissionsContract, method);
	const handler = mocks.handlers.get(channel);
	if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
	return handler;
}

describe("registerPermissionSettingsIpc", () => {
	beforeEach(() => mocks.handlers.clear());

	it("routes durable settings through BackendServices.permissions", async () => {
		const permissions = {
			getConfig: vi.fn(() => ({ enabled: true })),
		};
		const sessions = {
			getPermissionConfig: vi.fn(() => ({ enabled: false })),
		};
		registerPermissionSettingsIpc({ sessions, permissions } as any);

		expect([...mocks.handlers.keys()].sort()).toEqual(
			Object.keys(PermissionsContract.methods)
				.map((method) => channelOf(PermissionsContract, method))
				.sort(),
		);
		const handler = permissionHandler("getConfig");
		expect(await handler({})).toEqual({ enabled: true });
		expect(permissions.getConfig).toHaveBeenCalledOnce();
		expect(sessions.getPermissionConfig).not.toHaveBeenCalled();
	});
});

it("authenticates respondAsk with the invoking webContents", async () => {
	const respondAsk = vi.fn(() => false);
	const permissions = {
		getConfig: vi.fn(),
	};
	registerPermissionSettingsIpc({ sessions: { respondAsk }, permissions } as any);
	const handler = permissionHandler("respondAsk");
	const mainFrame = {};
	const sender = { id: 42, mainFrame };
	mocks.windows.add(sender);
	const mainEvent = { sender, senderFrame: mainFrame };
	expect(await handler(mainEvent, "question-id", { kind: "cancel" })).toBe(false);
	expect(await handler(mainEvent, "question-id", { kind: "cancel" }, 7)).toMatchObject({
		code: "invalid_arguments",
	});
	expect(respondAsk).toHaveBeenCalledExactlyOnceWith("question-id", { kind: "cancel" }, 42);
});
