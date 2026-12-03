import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
	windows: [] as object[],
	showHostPromptSheet: vi.fn(),
}));
vi.mock("electron", () => ({
	BrowserWindow: { getFocusedWindow: () => undefined, getAllWindows: () => host.windows },
}));
vi.mock("./host-prompt/window-sheets", () => ({ showHostPromptSheet: host.showHostPromptSheet }));

import { authorizeComputeOperation } from "./compute-approval";

describe("authorizeComputeOperation", () => {
	beforeEach(() => {
		host.windows = [{}];
		host.showHostPromptSheet.mockReset();
	});

	it("lets local fixture jobs through without asking", async () => {
		await authorizeComputeOperation({ kind: "submit_job", hostId: "local" });
		expect(host.showHostPromptSheet).not.toHaveBeenCalled();
	});

	it("asks in the host prompt on the main window and proceeds only on Allow", async () => {
		host.showHostPromptSheet.mockResolvedValueOnce(true);
		await authorizeComputeOperation({ kind: "submit_job", hostId: "10.0.0.1" });
		expect(host.showHostPromptSheet).toHaveBeenCalledWith(
			host.windows[0],
			expect.objectContaining({ title: "提交科研计算任务", detail: expect.stringContaining("10.0.0.1") }),
		);
		host.showHostPromptSheet.mockResolvedValueOnce(false);
		await expect(authorizeComputeOperation({ kind: "submit_job", hostId: "10.0.0.1" })).rejects.toThrow(
			"用户取消了远程操作",
		);
	});

	it("fails closed when there is no window to ask on", async () => {
		host.windows = [];
		await expect(authorizeComputeOperation({ kind: "cancel_job", jobId: "j1" })).rejects.toThrow();
		expect(host.showHostPromptSheet).not.toHaveBeenCalled();
	});
});
