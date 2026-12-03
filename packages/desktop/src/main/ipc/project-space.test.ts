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
const fakeRoster = () => ({
	list: vi.fn(async () => ({ projects: ["/p"], legacyImported: true })),
	add: vi.fn(async () => ({ root: "/p", roster: { projects: ["/p"], legacyImported: true } })),
	remove: vi.fn(async () => ({ projects: [], legacyImported: true })),
	importLegacy: vi.fn(async () => ({ projects: ["/p"], legacyImported: true })),
	isRegistered: vi.fn(async () => true),
});
const agentsFile = { trusted: true, exists: true, tooLarge: false, text: "# 口径\n" };
const fakeAgents = () => ({ read: vi.fn(async () => agentsFile), write: vi.fn(async () => agentsFile) });

it("forwards get/set to the project space service with the exact arguments", async () => {
	const space = { get: vi.fn(async () => ({ stage: "分析" })), set: vi.fn(async () => ({ stage: "写作" })) };
	registerProjectSpaceIpc(services, fakeRoster(), space, fakeAgents());

	expect(await invoke("projectSpace:getProjectMeta", "/p")).toStrictEqual({ stage: "分析" });
	expect(space.get).toHaveBeenCalledExactlyOnceWith("/p");
	expect(await invoke("projectSpace:setProjectMeta", "/p", { stage: "写作" })).toStrictEqual({
		stage: "写作",
	});
	expect(space.set).toHaveBeenCalledExactlyOnceWith("/p", { stage: "写作" });
});

it("rejects patches over the contract limits before reaching the service", async () => {
	const space = { get: vi.fn(), set: vi.fn() };
	registerProjectSpaceIpc(services, fakeRoster(), space, fakeAgents());

	expect(await invoke("projectSpace:setProjectMeta", "/p", { description: "长".repeat(501) })).toMatchObject({
		code: "invalid_arguments",
	});
	expect(space.set).not.toHaveBeenCalled();
});

it("forwards roster calls with the exact arguments", async () => {
	const roster = fakeRoster();
	registerProjectSpaceIpc(services, roster, { get: vi.fn(), set: vi.fn() }, fakeAgents());

	expect(await invoke("projectSpace:listProjects")).toStrictEqual({ projects: ["/p"], legacyImported: true });
	expect(await invoke("projectSpace:addProject", "/p")).toMatchObject({ root: "/p" });
	expect(roster.add).toHaveBeenCalledExactlyOnceWith("/p");
	await invoke("projectSpace:removeProject", "/p");
	expect(roster.remove).toHaveBeenCalledExactlyOnceWith("/p");
	await invoke("projectSpace:importLegacyProjects", ["/a", "/b"]);
	expect(roster.importLegacy).toHaveBeenCalledExactlyOnceWith(["/a", "/b"]);
});

it("rejects calls from sub frames and foreign webContents", async () => {
	const space = { get: vi.fn(), set: vi.fn() };
	const roster = fakeRoster();
	const agents = fakeAgents();
	registerProjectSpaceIpc(services, roster, space, agents);

	const subFrame = { sender: appSender, senderFrame: {} };
	const foreign = { sender: { mainFrame }, senderFrame: mainFrame };
	for (const event of [subFrame, foreign, {}]) {
		await expect(invokeFrom(event, "projectSpace:setProjectMeta", "/p", { stage: "x" })).rejects.toThrow(
			/main frame/,
		);
		await expect(invokeFrom(event, "projectSpace:getProjectMeta", "/p")).rejects.toThrow(/main frame/);
		await expect(invokeFrom(event, "projectSpace:listProjects")).rejects.toThrow(/main frame/);
		await expect(invokeFrom(event, "projectSpace:addProject", "/p")).rejects.toThrow(/main frame/);
		await expect(invokeFrom(event, "projectSpace:removeProject", "/p")).rejects.toThrow(/main frame/);
		await expect(invokeFrom(event, "projectSpace:importLegacyProjects", ["/p"])).rejects.toThrow(
			/main frame/,
		);
		await expect(invokeFrom(event, "projectSpace:readProjectAgents", "/p")).rejects.toThrow(/main frame/);
		await expect(invokeFrom(event, "projectSpace:writeProjectAgents", "/p", "x")).rejects.toThrow(
			/main frame/,
		);
	}
	expect(agents.read).not.toHaveBeenCalled();
	expect(agents.write).not.toHaveBeenCalled();
	for (const method of ["list", "add", "remove", "importLegacy"] as const)
		expect(roster[method]).not.toHaveBeenCalled();
	expect(space.set).not.toHaveBeenCalled();
	expect(space.get).not.toHaveBeenCalled();
});

it("forwards AGENTS.md read/write and rejects text over the contract limit", async () => {
	const agents = fakeAgents();
	registerProjectSpaceIpc(services, fakeRoster(), { get: vi.fn(), set: vi.fn() }, agents);

	expect(await invoke("projectSpace:readProjectAgents", "/p")).toStrictEqual(agentsFile);
	expect(agents.read).toHaveBeenCalledExactlyOnceWith("/p");
	expect(await invoke("projectSpace:writeProjectAgents", "/p", "# 口径")).toStrictEqual(agentsFile);
	expect(agents.write).toHaveBeenCalledExactlyOnceWith("/p", "# 口径");
	expect(await invoke("projectSpace:writeProjectAgents", "/p", "a".repeat(64 * 1024 + 1))).toMatchObject({
		code: "invalid_arguments",
	});
	expect(agents.write).toHaveBeenCalledOnce();
});
