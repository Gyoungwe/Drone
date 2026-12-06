import { AppContract, channelOf } from "@drone/shared";
import type { BrowserWindow } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	openHostPrompt: vi.fn(),
	broadcastToMobileGateway: vi.fn(),
}));

vi.mock("./host-prompt-window", () => ({
	openHostPrompt: mocks.openHostPrompt,
}));

vi.mock("../mobile-gateway/bootstrap", () => ({
	broadcastToMobileGateway: mocks.broadcastToMobileGateway,
}));

import { showHostPromptSheet } from "./window-sheets";

const CHANNEL = channelOf(AppContract, "hostPromptEvent");

const baseRequest = {
	kind: "confirm" as const,
	title: "确认远程计算任务",
	detail: "将在远程主机执行分析脚本。",
	approve: "允许",
	deny: "拒绝",
	hint: "仅在宿主弹窗中确认。",
};

function makeWindow(destroyed = false) {
	const send = vi.fn();
	const window = {
		isDestroyed: () => destroyed,
		webContents: { send },
	} as unknown as BrowserWindow;
	return { window, send };
}

describe("showHostPromptSheet app:hostPromptEvent emission", () => {
	beforeEach(() => {
		mocks.openHostPrompt.mockReset();
		mocks.broadcastToMobileGateway.mockReset();
	});

	it("emits open=true when shown and open=false in finally when resolved", async () => {
		const { window, send } = makeWindow();
		let resolvePrompt!: (value: boolean) => void;
		mocks.openHostPrompt.mockImplementationOnce(
			() =>
				new Promise<boolean>((resolve) => {
					resolvePrompt = resolve;
				}),
		);

		const pending = showHostPromptSheet(window, baseRequest);
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenNthCalledWith(1, CHANNEL, { open: true, title: baseRequest.title });
		expect(mocks.broadcastToMobileGateway).toHaveBeenNthCalledWith(1, CHANNEL, {
			open: true,
			title: baseRequest.title,
		});

		resolvePrompt(true);
		await expect(pending).resolves.toBe(true);
		expect(send).toHaveBeenCalledTimes(2);
		expect(send).toHaveBeenNthCalledWith(2, CHANNEL, { open: false, title: "" });
		expect(mocks.broadcastToMobileGateway).toHaveBeenNthCalledWith(2, CHANNEL, {
			open: false,
			title: "",
		});
	});

	it("still emits open=false when openHostPrompt rejects", async () => {
		const { window, send } = makeWindow();
		mocks.openHostPrompt.mockRejectedValueOnce(new Error("sheet crashed"));

		await expect(showHostPromptSheet(window, baseRequest)).rejects.toThrow("sheet crashed");
		expect(send.mock.calls).toEqual([
			[CHANNEL, { open: true, title: baseRequest.title }],
			[CHANNEL, { open: false, title: "" }],
		]);
		expect(mocks.broadcastToMobileGateway.mock.calls).toEqual([
			[CHANNEL, { open: true, title: baseRequest.title }],
			[CHANNEL, { open: false, title: "" }],
		]);
	});
});

describe("showHostPromptSheet app:hostPromptEvent guards and queueing", () => {
	beforeEach(() => {
		mocks.openHostPrompt.mockReset();
		mocks.broadcastToMobileGateway.mockReset();
	});

	it("does not emit when signal is already aborted or window is already destroyed", async () => {
		const { window, send } = makeWindow();
		const controller = new AbortController();
		controller.abort();
		await expect(showHostPromptSheet(window, baseRequest, controller.signal)).resolves.toBe(false);

		const destroyed = makeWindow(true);
		await expect(showHostPromptSheet(destroyed.window, baseRequest)).resolves.toBe(false);

		expect(mocks.openHostPrompt).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
		expect(destroyed.send).not.toHaveBeenCalled();
		expect(mocks.broadcastToMobileGateway).not.toHaveBeenCalled();
	});

	it("emits queued sheets sequentially without overlapping open events", async () => {
		const { window, send } = makeWindow();
		let resolveFirst!: (value: boolean) => void;
		mocks.openHostPrompt
			.mockImplementationOnce(
				() =>
					new Promise<boolean>((resolve) => {
						resolveFirst = resolve;
					}),
			)
			.mockResolvedValueOnce(false);

		const first = showHostPromptSheet(window, { ...baseRequest, title: "第一个弹窗" });
		const second = showHostPromptSheet(window, { ...baseRequest, title: "第二个弹窗" });

		expect(send.mock.calls).toEqual([[CHANNEL, { open: true, title: "第一个弹窗" }]]);
		resolveFirst(true);
		await expect(first).resolves.toBe(true);
		await expect(second).resolves.toBe(false);
		expect(send.mock.calls).toEqual([
			[CHANNEL, { open: true, title: "第一个弹窗" }],
			[CHANNEL, { open: false, title: "" }],
			[CHANNEL, { open: true, title: "第二个弹窗" }],
			[CHANNEL, { open: false, title: "" }],
		]);
	});
});
