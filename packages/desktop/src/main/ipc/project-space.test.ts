import { expect, it, vi } from "vitest";
import { registerProjectSpaceIpc } from "./project-space";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
		removeHandler: vi.fn(),
	},
}));

function invoke(channel: string, ...args: unknown[]) {
	const handler = handlers.get(channel);
	if (!handler) throw new Error(`Test IPC handler was not registered: ${channel}`);
	return handler({}, ...args);
}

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
