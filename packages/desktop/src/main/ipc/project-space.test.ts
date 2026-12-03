import { expect, it, vi } from "vitest";
import { registerProjectSpaceIpc } from "./project-space";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
const windows = vi.hoisted(() => new Set<unknown>());
vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
		removeHandler: vi.fn(),
	},
	BrowserWindow: { fromWebContents: (sender: unknown) => (windows.has(sender) ? {} : null) },
}));

const mainFrame = {};
const appSender = { mainFrame };
windows.add(appSender);

function invokeFrom(event: unknown, channel: string, ...args: unknown[]) {
	const handler = handlers.get(channel);
	if (!handler) throw new Error(`Test IPC handler was not registered: ${channel}`);
	return handler(event, ...args);
}
const invoke = (channel: string, ...args: unknown[]) =>
	invokeFrom({ sender: appSender, senderFrame: mainFrame }, channel, ...args);

const services = {} as Parameters<typeof registerProjectSpaceIpc>[0];

it("forwards get/set to the project space service with the exact arguments", async () => {
	const space = { get: vi.fn(async () => ({ stage: "分析" })), set: vi.fn(async () => ({ stage: "写作" })) };
	registerProjectSpaceIpc(services, space);

	expect(await invoke("projectSpace:getProjectMeta", "/p")).toStrictEqual({ stage: "分析" });
	expect(space.get).toHaveBeenCalledExactlyOnceWith("/p");
	expect(await invoke("projectSpace:setProjectMeta", "/p", { stage: "写作" })).toStrictEqual({
		stage: "写作",
	});
	expect(space.set).toHaveBeenCalledExactlyOnceWith("/p", { stage: "写作" });
});

it("rejects patches over the contract limits before reaching the service", async () => {
	const space = { get: vi.fn(), set: vi.fn() };
	registerProjectSpaceIpc(services, space);

	expect(await invoke("projectSpace:setProjectMeta", "/p", { description: "长".repeat(501) })).toMatchObject({
		code: "invalid_arguments",
	});
	expect(space.set).not.toHaveBeenCalled();
});

it("rejects calls from sub frames and foreign webContents", async () => {
	const space = { get: vi.fn(), set: vi.fn() };
	registerProjectSpaceIpc(services, space);

	const subFrame = { sender: appSender, senderFrame: {} };
	const foreign = { sender: { mainFrame }, senderFrame: mainFrame };
	for (const event of [subFrame, foreign, {}]) {
		await expect(invokeFrom(event, "projectSpace:setProjectMeta", "/p", { stage: "x" })).rejects.toThrow(
			/main frame/,
		);
		await expect(invokeFrom(event, "projectSpace:getProjectMeta", "/p")).rejects.toThrow(/main frame/);
	}
	expect(space.set).not.toHaveBeenCalled();
	expect(space.get).not.toHaveBeenCalled();
});
