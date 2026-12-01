// @vitest-environment node
import { type PluginRuntimeSource, setReplyLanguage } from "@drone/backend";
import { beforeEach, describe, expect, it, vi } from "vitest";

const desktop = vi.hoisted(() => ({
	showMessageBox: vi.fn(),
	contents: { isDestroyed: vi.fn(() => false) },
	window: {},
}));
vi.mock("electron", () => ({
	app: { getPath: () => "/unused" },
	BrowserWindow: { fromWebContents: () => desktop.window },
	dialog: { showMessageBox: desktop.showMessageBox },
	webContents: { fromId: () => desktop.contents },
}));

import { approveDesktopRuntime } from "./runtime-host";

// T685 addendum: the plugin event prompt (an Electron message box raised by the main process) gets a third
// choice, "allow for this session", and says which plugin, which event and what the choice means.

const source: PluginRuntimeSource = {
	pluginId: "@gyoungwe/pi-knowledge",
	packageRoot: "/k",
	entrypoint: "/k/runtime.mjs",
};
const owner = { id: 1, isDestroyed: () => false };
const shown = () =>
	desktop.showMessageBox.mock.calls.at(-1)?.[1] as { message: string; detail: string; buttons: string[] };

beforeEach(() => {
	desktop.showMessageBox.mockReset();
	desktop.contents.isDestroyed.mockReturnValue(false);
});

describe("native event prompt", () => {
	it.each([
		["zh", ["拒绝", "允许", "本会话允许"], "本次会话内 @gyoungwe/pi-knowledge 的「context」事件不再询问"],
		["en", ["Deny", "Allow", "Allow for this session"], 'is not asked again about "context" in this session'],
	] as const)("offers three choices and explains them (%s)", async (language, buttons, explained) => {
		setReplyLanguage(language);
		desktop.showMessageBox.mockResolvedValue({ response: 2 });
		expect(await approveDesktopRuntime(owner, source, "native:event:context")).toBe("session");
		const prompt = shown();
		expect(prompt.buttons).toEqual(buttons);
		expect(prompt.message).toContain("@gyoungwe/pi-knowledge");
		expect(prompt.message).toContain("context");
		expect(prompt.detail).toContain(explained);
		expect(desktop.showMessageBox).toHaveBeenCalledWith(
			desktop.window,
			expect.objectContaining({ defaultId: 0, cancelId: 0 }),
		);
	});

	it("maps deny, allow once and a closed window", async () => {
		setReplyLanguage("en");
		desktop.showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 });
		expect(await approveDesktopRuntime(owner, source, "native:event:tool_execution_end")).toBe(false);
		expect(await approveDesktopRuntime(owner, source, "native:event:tool_execution_end")).toBe(true);
		desktop.showMessageBox.mockResolvedValueOnce({ response: 2 });
		desktop.contents.isDestroyed.mockReturnValueOnce(false).mockReturnValue(true);
		expect(await approveDesktopRuntime(owner, source, "native:event:tool_execution_end")).toBe(false);
	});

	it("keeps the two-choice prompt for everything else", async () => {
		setReplyLanguage("en");
		desktop.showMessageBox.mockResolvedValue({ response: 1 });
		expect(await approveDesktopRuntime(owner, source, "capability:files.writeText")).toBe(true);
		expect(shown().buttons).toEqual(["Deny", "Allow"]);
	});
});
