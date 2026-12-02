// @vitest-environment jsdom
import type { UpdateState } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, useI18nStore } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { useUpdateStore } from "../../stores/update";
import { DEFAULT_SIDEBAR_PREFS, parseSidebarPrefs, useSidebarPrefs } from "../sidebar-prefs";
import { updateAction } from "../update-action";
import { AccountFooter } from "./AccountFooter";

vi.stubGlobal("React", React);

const appInfo = {
	name: "Drone",
	version: "0.33.4",
	electron: "",
	chrome: "",
	node: "",
	platform: "darwin",
	arch: "arm64",
	repoUrl: "https://github.com/x/drone",
};
const pi = {
	getAppInfo: vi.fn(async () => appInfo),
	checkForUpdates: vi.fn(async () => undefined),
	downloadUpdate: vi.fn(async () => undefined),
	openExternal: vi.fn(async () => undefined),
};
const t = ((key: string, vars?: Record<string, unknown>) =>
	translate("zh", key as never, vars as never)) as Parameters<typeof updateAction>[2];

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	vi.stubGlobal("pi", pi);
	useSidebarPrefs.setState(DEFAULT_SIDEBAR_PREFS);
	useUpdateStore.setState({ state: null });
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	act(() => useSettingsStore.setState({ open: false }));
});

describe("AccountFooter", () => {
	it("shows the unset name and version, and opens the full settings page directly (no small menu)", async () => {
		const openWith = vi.fn();
		useSettingsStore.setState({ openWith });
		render(<AccountFooter />);
		const footer = screen.getByTestId("v2-account");
		await waitFor(() => expect(footer.textContent).toContain("Drone 0.33.4"));
		expect(footer.textContent).toContain("未设置称呼");
		expect(footer.textContent).not.toContain("···");

		fireEvent.click(screen.getByRole("button", { name: "账户" }));
		expect(openWith).toHaveBeenCalledWith("appearance");
	});

	it("lands on About when an update is waiting, and flags it next to the version", () => {
		const openWith = vi.fn();
		useSettingsStore.setState({ openWith });
		useUpdateStore.setState({ state: { phase: "available", version: "0.34.0", manual: false } });
		render(<AccountFooter />);
		expect(screen.getByTestId("v2-account").textContent).toContain("有新版本");
		fireEvent.click(screen.getByRole("button", { name: "账户" }));
		expect(openWith).toHaveBeenCalledWith("about");
	});

	it("shows the nickname initial once it is set", () => {
		useSidebarPrefs.setState({ nickname: "洋伟" });
		render(<AccountFooter />);
		expect(screen.getByTestId("v2-account").textContent).toContain("洋");
	});
});

describe("update action", () => {
	it("the update item follows the update state", () => {
		const label = (state: UpdateState | null) => updateAction(state, appInfo, t).label;
		expect(label(null)).toBe("检查更新");
		expect(updateAction({ phase: "checking" }, appInfo, t).disabled).toBe(true);
		expect(label({ phase: "available", version: "0.34.0", manual: false })).toBe("下载新版本 v0.34.0");
		expect(label({ phase: "downloading", version: "0.34.0", percent: 41.6 })).toBe("正在下载 42%");
		expect(label({ phase: "downloaded", version: "0.34.0" })).toBe("重启以安装 v0.34.0");

		updateAction({ phase: "available", version: "0.34.0", manual: true }, appInfo, t).onSelect();
		expect(pi.openExternal).toHaveBeenCalledWith("https://github.com/x/drone/releases/tag/v0.34.0");
		updateAction(null, appInfo, t).onSelect();
		expect(pi.checkForUpdates).toHaveBeenCalledOnce();
	});

	it("validates a stored nickname at the storage boundary", () => {
		expect(parseSidebarPrefs(JSON.stringify({ nickname: 3 })).nickname).toBe("");
		expect(parseSidebarPrefs(JSON.stringify({ nickname: ` ${"长".repeat(60)} ` })).nickname).toHaveLength(40);
	});
});
