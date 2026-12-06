import { expect, it, vi } from "vitest";
import { registerResourceBriefsIpc } from "./resource-briefs";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
const mainFrame = vi.hoisted(() => ({}));
const mainSender = vi.hoisted(() => ({ mainFrame }));
vi.mock("electron", () => ({
	BrowserWindow: {
		fromWebContents: (sender: unknown) => (sender === mainSender ? {} : null),
	},
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
		removeHandler: vi.fn(),
	},
}));

function invoke(channel: string, ...args: unknown[]) {
	const handler = handlers.get(channel);
	if (!handler) throw new Error(`Test IPC handler was not registered: ${channel}`);
	return handler({ sender: mainSender, senderFrame: mainFrame }, ...args);
}

it("dispatches each resource brief method with the exact service arguments", async () => {
	const item = { kind: "skill", id: "scanpy", name: "scanpy", description: "Single-cell analysis" };
	const brief = { zh: "单细胞数据分析", source: "user", fresh: true, updatedAt: 1 };
	const briefs = {
		get: vi.fn(async () => ({ "skill:scanpy": brief })),
		generate: vi.fn(async () => ({ status: "unavailable" as const })),
		set: vi.fn(async () => brief),
	};
	const services = { sessionEngine: {}, models: {} } as unknown as Parameters<
		typeof registerResourceBriefsIpc
	>[0];
	registerResourceBriefsIpc(services, briefs as never);

	expect(await invoke("resourceBriefs:getResourceBriefs", [item])).toStrictEqual({ "skill:scanpy": brief });
	expect(briefs.get).toHaveBeenCalledExactlyOnceWith([item]);
	expect(await invoke("resourceBriefs:generateResourceBriefs", [item])).toStrictEqual({
		status: "unavailable",
	});
	expect(briefs.generate).toHaveBeenCalledExactlyOnceWith([item]);
	expect(await invoke("resourceBriefs:setResourceBrief", "skill:scanpy", "单细胞数据分析")).toStrictEqual(
		brief,
	);
	expect(briefs.set).toHaveBeenCalledExactlyOnceWith("skill:scanpy", "单细胞数据分析");
});
