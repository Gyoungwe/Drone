import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	windows: new Set<unknown>(),
}));

vi.mock("electron", () => ({
	app: {
		getLoginItemSettings: () => ({ wasOpenedAtLogin: false }),
		getPath: () => "/tmp",
		getVersion: () => "0.0.0",
	},
	BrowserWindow: {
		fromWebContents: (sender: unknown) => (mocks.windows.has(sender) ? {} : null),
		getAllWindows: () => [],
	},
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			mocks.handlers.set(channel, handler),
		removeHandler: vi.fn(),
	},
}));

vi.mock("../updater", () => ({
	onUpdateState: vi.fn(),
}));

import {
	channelOf,
	type PermissionRequest,
	type PermissionResolved,
	PermissionsContract,
} from "@drone/shared";
import { createMobileCallerEvent } from "./caller-guard";
import { forwardSessionEvents } from "./index";
import { registerPermissionSettingsIpc } from "./permissions";

function permissionHandler(method: keyof typeof PermissionsContract.methods) {
	const channel = channelOf(PermissionsContract, method);
	const handler = mocks.handlers.get(channel);
	if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
	return handler;
}

describe("registerPermissionSettingsIpc", () => {
	beforeEach(() => mocks.handlers.clear());

	it("routes durable settings through BackendServices.permissions and approvals through BackendServices.approvals", async () => {
		const permissions = {
			getConfig: vi.fn(() => ({ enabled: true })),
		};
		const approvals = {
			respond: vi.fn(),
		};
		const sessions = {
			getPermissionConfig: vi.fn(() => ({ enabled: false })),
		};
		registerPermissionSettingsIpc({ sessions, permissions, approvals } as any);

		expect([...mocks.handlers.keys()].sort()).toEqual(
			Object.keys(PermissionsContract.methods)
				.map((method) => channelOf(PermissionsContract, method))
				.sort(),
		);
		const handler = permissionHandler("getConfig");
		expect(await handler({})).toEqual({ enabled: true });
		expect(permissions.getConfig).toHaveBeenCalledOnce();
		expect(sessions.getPermissionConfig).not.toHaveBeenCalled();

		const mainFrame = {};
		const sender = { id: 9, mainFrame };
		mocks.windows.add(sender);
		await permissionHandler("respondPermission")({ sender, senderFrame: mainFrame }, "perm-1", "allow");
		expect(approvals.respond).toHaveBeenCalledExactlyOnceWith("perm-1", "allow");
	});
});

it("authenticates respondAsk with the invoking webContents", async () => {
	const respondAsk = vi.fn(() => false);
	const permissions = {
		getConfig: vi.fn(),
	};
	const approvals = { respond: vi.fn() };
	registerPermissionSettingsIpc({ sessions: { respondAsk }, permissions, approvals } as any);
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

it("forwards approvals and askResolved events to the renderer channel", () => {
	let onAskResolvedCb: ((result: { sessionId: string; requestId: string }) => void) | undefined;
	let onPermReqCb: ((req: PermissionRequest) => void) | undefined;
	let onPermResCb: ((res: PermissionResolved) => void) | undefined;
	const emit = vi.fn();
	const noopOff = () => () => undefined;

	forwardSessionEvents(
		{
			onEvent: noopOff,
			onAskRequest: noopOff,
			onAskResolved: (cb) => {
				onAskResolvedCb = cb;
				return () => undefined;
			},
			onTrustRequest: noopOff,
			onLoginEvent: noopOff,
			onMcpStatus: noopOff,
		},
		{
			onRequest: (cb) => {
				onPermReqCb = cb;
				return () => undefined;
			},
			onResolved: (cb) => {
				onPermResCb = cb;
				return () => undefined;
			},
		},
		emit,
	);

	const askRes = { sessionId: "s1", requestId: "ask-1" };
	const permReq: PermissionRequest = {
		id: "p1",
		sessionId: "s1",
		title: "echo hi",
		message: "Run shell command",
		kind: "command",
	};
	const permRes: PermissionResolved = { sessionId: "s1", requestId: "p1", answered: true };

	onAskResolvedCb?.(askRes);
	onPermReqCb?.(permReq);
	onPermResCb?.(permRes);

	expect(emit).toHaveBeenCalledWith(channelOf(PermissionsContract, "askResolved"), askRes);
	expect(emit).toHaveBeenCalledWith(channelOf(PermissionsContract, "permissionRequest"), permReq);
	expect(emit).toHaveBeenCalledWith(channelOf(PermissionsContract, "permissionResolved"), permRes);
});

it("listPendingPrompts enforces main-frame guard, isolates ownerId, and strips trusts for mobile callers", async () => {
	mocks.handlers.clear();
	const perm = { id: "p-1", sessionId: "s1", title: "run", message: "run cmd", kind: "command" as const };
	const ask = { id: "a-1", sessionId: "s1", toolCallId: "tc-1", questions: [] };
	const trust = { id: "t-1", cwd: "/proj", options: [{ key: "trust" as const }] };
	const listPendingAsks = vi.fn(() => [ask]);
	const listPendingTrusts = vi.fn(() => [trust]);
	const approvals = { listPending: vi.fn(() => [perm]), respond: vi.fn() };
	registerPermissionSettingsIpc({
		sessions: { listPendingAsks, listPendingTrusts },
		permissions: { getConfig: vi.fn() },
		approvals,
	} as unknown as Parameters<typeof registerPermissionSettingsIpc>[0]);

	const handler = permissionHandler("listPendingPrompts");
	const mainFrame = {};
	const sender = { id: 7, mainFrame };
	mocks.windows.add(sender);

	await expect(handler({ sender, senderFrame: {} })).rejects.toThrow(/main frame/);

	const desktopRes = await handler({ sender, senderFrame: mainFrame });
	expect(desktopRes).toEqual({ permissions: [perm], asks: [ask], trusts: [trust] });
	expect(listPendingAsks).toHaveBeenCalledWith(7);

	const mobileEvent = createMobileCallerEvent(1);
	const mobileRes = await handler(mobileEvent);
	expect(mobileRes).toEqual({ permissions: [perm], asks: [ask], trusts: [] });
	expect(listPendingAsks).toHaveBeenLastCalledWith(mobileEvent.sender.id);
});
