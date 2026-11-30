import { channelOf, type PiApi, UiPluginsContract, type UiPluginsEventPayload } from "@drone/shared";
import { describe, expect, it, vi } from "vitest";

/**
 * 回归（v0.29.0 启动白屏）：preload 在加载时就为每个契约方法解析 IPC 通道，
 * 缺一条映射就会抛错，window.pi 整个不注入。这里用假 electron 真实加载 preload，
 * 确认不抛错、window.pi 被注入，且每个契约方法都有通道。
 */
const exposed: Record<string, unknown> = {};
const ipc = vi.hoisted(() => ({
	invoke: vi.fn(async () => undefined),
	on: vi.fn<(channel: string, listener: (event: unknown, payload: unknown) => void) => void>(),
	removeListener: vi.fn(),
}));
vi.mock("electron", () => ({
	contextBridge: { exposeInMainWorld: (key: string, value: unknown) => (exposed[key] = value) },
	ipcRenderer: {
		...ipc,
		send: vi.fn(),
		sendSync: vi.fn(() => undefined),
	},
	webUtils: { getPathForFile: () => "" },
}));

describe("preload", () => {
	it("loads without throwing and exposes window.pi with memory methods", async () => {
		await expect(import("./index")).resolves.toBeDefined();
		const pi = exposed.pi as Record<string, unknown>;
		expect(pi).toBeTruthy();
		for (const name of ["memoryList", "memoryRemove", "memoryPromote", "memoryPromoteToKnowledge", "command"])
			expect(typeof pi[name]).toBe("function");
	}, 15_000);

	it("exposes the desktop background jobs methods on window.pi", async () => {
		await import("./index");
		expect(exposed.pi).toEqual(
			expect.objectContaining({
				getBackgroundJobsStatus: expect.any(Function),
				setBackgroundJobsEnabled: expect.any(Function),
				setBackgroundJobsDailyLimit: expect.any(Function),
			}),
		);
	});

	it("routes app aliases through the app contract and forwards optional arguments", async () => {
		await import("./index");
		const pi = exposed.pi as PiApi;
		expect(pi.platform).toBe(process.platform);
		await pi.getAppInfo();
		await pi.previewFile("/papers/source.pdf", undefined, true);
		await pi.openResourceExternal("paper.pdf", "/papers", true);
		await pi.pickPath("directory");
		expect(ipc.invoke.mock.calls).toEqual([
			["app:getInfo"],
			["app:filePreview", "/papers/source.pdf", undefined, true],
			["app:resourceOpenExternal", "paper.pdf", "/papers", true],
			["app:pickPath", "directory"],
		]);
	});

	it.each([
		{ method: "onUpdateEvent", channel: "app:updateEvent", payload: { phase: "checking" } },
		{
			method: "onResearchSkillUpdateEvent",
			channel: "skillPacks:updateEvent",
			payload: { phase: "checking" },
		},
		{ method: "onDesktopCommand", channel: "app:desktopCommand", payload: "new-task" },
		{ method: "onKnowledgeEvent", channel: "pluginRoutes:event", payload: { kind: "invalidate" } },
	] as const)(
		"$method subscribes to $channel and removes its listener",
		async ({ method, channel, payload }) => {
			await import("./index");
			const pi = exposed.pi as PiApi;
			const receive = vi.fn();
			const unsubscribe = pi[method](receive);
			const registration = ipc.on.mock.lastCall;
			if (!registration) throw new Error(`Missing IPC listener: ${channel}`);
			const [actualChannel, listener] = registration;
			expect(actualChannel).toBe(channel);
			listener({}, payload);
			expect(receive).toHaveBeenCalledExactlyOnceWith(payload);
			unsubscribe();
			expect(ipc.removeListener).toHaveBeenLastCalledWith(channel, listener);
		},
	);
});

it("keeps the plugin-api route methods on the neutral plugin route and app channels", async () => {
	await import("./index");
	const pi = exposed.pi as PiApi;
	ipc.invoke.mockClear();
	await pi.invokeKnowledge({ operation: "overview", input: { cwd: "/vault" } });
	await pi.invokeDaily({ operation: "state" });
	await pi.invokeZotero({ operation: "localWrite.clear" });
	await pi.getZoteroStatus();
	await pi.getZoteroLocalWrite();
	await pi.formalKnowledgeVault();
	await pi.checkResearchSkills();
	await pi.updateResearchSkills();
	await pi.restartForResearchSkills();
	expect(ipc.invoke.mock.calls).toEqual([
		["pluginRoutes:invoke", { domain: "knowledge", operation: "overview", input: { cwd: "/vault" } }],
		["pluginRoutes:invoke", { domain: "daily", operation: "state" }],
		["pluginRoutes:invoke", { domain: "zotero", operation: "localWrite.clear" }],
		["pluginRoutes:invoke", { domain: "zotero", operation: "status" }],
		["pluginRoutes:invoke", { domain: "zotero", operation: "localWrite.get" }],
		["app:managedVaultRoot"],
		["skillPacks:check"],
		["skillPacks:update"],
		["skillPacks:restart"],
	]);
});

it("pins the bound route domain so callers cannot spoof another domain via spread", async () => {
	await import("./index");
	const pi = exposed.pi as PiApi;
	ipc.invoke.mockClear();
	const spoofed = Object.assign({ operation: "localWrite.authorize" }, { domain: "zotero" });
	await pi.invokeKnowledge(spoofed);
	expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith("pluginRoutes:invoke", {
		domain: "knowledge",
		operation: "localWrite.authorize",
	});
});

it("forwards config events with and without a package receipt through the existing listener", async () => {
	await import("./index");
	const pi = exposed.pi as PiApi;
	const receive = vi.fn();
	const off = pi.onUiPluginsEvent(receive);
	const binding = ipc.on.mock.lastCall;
	if (!binding) throw new Error("UI plugin event listener was not registered");
	const [channel, listener] = binding;
	expect(channel).toBe(channelOf(UiPluginsContract, "event"));
	const legacy: UiPluginsEventPayload = { kind: "config" };
	const pending: UiPluginsEventPayload = { kind: "config", reloadUi: false };
	const withReceipt: UiPluginsEventPayload = {
		kind: "config",
		receipt: {
			operation: "install",
			packageName: "fixture",
			source: "npm:fixture",
			scope: "user",
			status: "succeeded",
			effect: "next-session",
			events: [{ type: "enabled", at: 1 }],
		},
	};
	listener({}, legacy);
	listener({}, pending);
	listener({}, withReceipt);
	expect(receive.mock.calls).toEqual([[legacy], [pending], [withReceipt]]);
	off();
	expect(ipc.removeListener).toHaveBeenCalledWith(channel, listener);
});

describe("preload decision model", () => {
	it("exposes the decision model settings methods on window.pi", async () => {
		await import("./index");
		const pi = exposed.pi as PiApi;
		for (const name of [
			"getDecisionModelSettings",
			"saveDecisionModelSettings",
			"setDecisionModelApiKey",
			"clearDecisionModelApiKey",
			"testDecisionModelConnection",
		] as const)
			expect(typeof pi[name]).toBe("function");
		ipc.invoke.mockClear();
		await pi.setDecisionModelApiKey("sk-1");
		expect(ipc.invoke.mock.calls).toEqual([["decisionModel:setDecisionModelApiKey", "sk-1"]]);
		ipc.invoke.mockClear();
	});
});
