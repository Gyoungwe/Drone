import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	windows: new Set<unknown>(),
	removeHandler: vi.fn((channel: string) => mocks.handlers.delete(channel)),
	openPath: vi.fn(async () => ""),
	trashItem: vi.fn(async () => undefined),
}));

vi.mock("electron", () => ({
	BrowserWindow: {
		fromWebContents: (sender: unknown) => (mocks.windows.has(sender) ? {} : null),
	},
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			mocks.handlers.set(channel, handler),
		removeHandler: mocks.removeHandler,
	},
	shell: { openPath: mocks.openPath, trashItem: mocks.trashItem },
}));

import { channelOf, McpContract } from "@drone/shared";
import { registerMcpIpc } from "./mcp";

function handlerFor(method: keyof typeof McpContract.methods) {
	const channel = channelOf(McpContract, method);
	const handler = mocks.handlers.get(channel);
	if (!handler) throw new Error(`Missing IPC handler for ${channel}`);
	return handler;
}

const status = {
	version: 1 as const,
	servers: [],
	totalTools: 0,
	totalResources: 0,
	connectedCount: 0,
	disabledCount: 0,
};
const config = { path: "/tmp/.mcp.json", cwd: null, servers: [] };

describe("registerMcpIpc", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
		mocks.removeHandler.mockClear();
		mocks.openPath.mockClear();
		mocks.trashItem.mockClear();
	});

	it("routes status and config through the MCP contract", async () => {
		const mcp = {
			getStatus: vi.fn(async () => status),
			getConfig: vi.fn(async () => config),
		};
		const backend = {
			mcp,
			setMcpServerEnabled: vi.fn(async () => config),
		} as any;
		registerMcpIpc(backend);

		expect(await handlerFor("getStatus")({}, undefined)).toEqual(status);
		expect(await handlerFor("getConfig")({}, undefined)).toEqual(config);
		expect(mcp.getStatus).toHaveBeenCalledWith(undefined);
		expect(mcp.getConfig).toHaveBeenCalledWith(undefined);
	});

	it("validates toggle arguments before invoking the backend", async () => {
		const backend = {
			mcp: { getStatus: vi.fn(async () => status), getConfig: vi.fn(async () => config) },
			setMcpServerEnabled: vi.fn(async () => config),
		} as any;
		registerMcpIpc(backend);
		const mainFrame = {};
		const sender = { mainFrame };
		mocks.windows.add(sender);
		const mainEvent = { sender, senderFrame: mainFrame };

		const invalid = await handlerFor("setServerEnabled")(mainEvent, "docs", "true");
		expect(invalid).toMatchObject({ code: "invalid_arguments", severity: "error" });
		expect(backend.setMcpServerEnabled).not.toHaveBeenCalled();
	});

	it("opens only the resolved configuration path", async () => {
		const backend = {
			mcp: { getStatus: vi.fn(async () => status), getConfig: vi.fn(async () => config) },
			setMcpServerEnabled: vi.fn(async () => config),
		} as any;
		registerMcpIpc(backend);
		const mainFrame = {};
		const sender = { mainFrame };
		mocks.windows.add(sender);
		await handlerFor("openConfig")({ sender, senderFrame: mainFrame }, undefined);
		expect(mocks.openPath).toHaveBeenCalledWith(config.path);
	});

	it("uses the composition-root service when the host is passed directly", async () => {
		const mcp = {
			getStatus: vi.fn(() => status),
			getConfig: vi.fn(async () => config),
			setServerEnabled: vi.fn(async () => config),
		};
		registerMcpIpc({ sessions: {}, mcp } as unknown as Parameters<typeof registerMcpIpc>[0]);
		const mainFrame = {};
		const sender = { mainFrame };
		mocks.windows.add(sender);
		await handlerFor("setServerEnabled")({ sender, senderFrame: mainFrame }, "docs", true, undefined);
		expect(mcp.setServerEnabled).toHaveBeenCalledWith("docs", true, undefined);
	});

	it("uses the explicit MCP service for toggles", async () => {
		const mcp = {
			getStatus: vi.fn(() => status),
			getConfig: vi.fn(async () => config),
			setServerEnabled: vi.fn(async () => config),
		};
		const backend = { mcp } as any;
		registerMcpIpc(backend, { mcp });
		const mainFrame = {};
		const sender = { mainFrame };
		mocks.windows.add(sender);
		await handlerFor("setServerEnabled")({ sender, senderFrame: mainFrame }, "docs", true, undefined);
		expect(mcp.setServerEnabled).toHaveBeenCalledWith("docs", true, undefined);
	});
});

describe("registerMcpIpc destructive main-frame guards", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
		mocks.removeHandler.mockClear();
		mocks.openPath.mockClear();
		mocks.trashItem.mockClear();
	});

	it("enforces main-frame protection on removeServer and removeUserSkill", async () => {
		const mainFrame = {};
		const sender = { mainFrame };
		mocks.windows.add(sender);
		const mainEvent = { sender, senderFrame: mainFrame };
		const subframeEvent = { sender, senderFrame: {} };

		const mcp = {
			getStatus: vi.fn(() => status),
			getConfig: vi.fn(async () => config),
			setServerEnabled: vi.fn(async () => config),
			removeServer: vi.fn(async () => config),
			removeUserSkill: vi.fn(
				async (skillPath: string, _cwd?: string, trash?: (p: string) => Promise<void>) => {
					await trash?.(skillPath);
				},
			),
		};
		registerMcpIpc({ sessions: {}, mcp } as unknown as Parameters<typeof registerMcpIpc>[0]);

		await expect(handlerFor("removeServer")(subframeEvent, "pubmed", undefined)).rejects.toThrow(
			/main frame/,
		);
		await expect(
			handlerFor("removeUserSkill")(subframeEvent, "/home/u/.pi/agent/skills/s/SKILL.md", undefined),
		).rejects.toThrow(/main frame/);
		expect(mcp.removeServer).not.toHaveBeenCalled();
		expect(mcp.removeUserSkill).not.toHaveBeenCalled();

		await expect(handlerFor("removeServer")(mainEvent, "pubmed", undefined)).resolves.toEqual(config);
		await handlerFor("removeUserSkill")(mainEvent, "/home/u/.pi/agent/skills/s/SKILL.md", undefined);
		expect(mocks.trashItem).toHaveBeenCalledWith("/home/u/.pi/agent/skills/s/SKILL.md");
	});
});
