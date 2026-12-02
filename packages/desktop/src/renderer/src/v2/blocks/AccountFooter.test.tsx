// @vitest-environment jsdom
import type { UpdateState } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useContextMenuStore } from "../../components/ui/ContextMenu";
import { translate, useI18nStore } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { useUpdateStore } from "../../stores/update";
import { accountMenuHeight, buildAccountMenu, updateMenuItem } from "../account-menu";
import { DEFAULT_SIDEBAR_PREFS, parseSidebarPrefs, useSidebarPrefs } from "../sidebar-prefs";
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
	translate("zh", key as never, vars as never)) as Parameters<typeof buildAccountMenu>[2];

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	vi.stubGlobal("pi", pi);
	useSidebarPrefs.setState(DEFAULT_SIDEBAR_PREFS);
	useUpdateStore.setState({ state: null });
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	useContextMenuStore.setState({ menu: null, prompt: null });
});

describe("AccountFooter", () => {
	it("shows the unset name, the app version and opens the account menu above the button", async () => {
		render(<AccountFooter />);
		const footer = screen.getByTestId("v2-account");
		await waitFor(() => expect(footer.textContent).toContain("Drone 0.33.4"));
		expect(footer.textContent).toContain("未设置称呼");

		fireEvent.click(screen.getByRole("button", { name: "账户" }));
		const ids = useContextMenuStore.getState().menu?.groups.map((g) => g.map((i) => i.id));
		expect(ids).toEqual([["nickname"], ["settings:appearance", "settings:models"], ["update", "about"]]);
	});

	it("sets the nickname through the shared text prompt and shows its initial", () => {
		render(<AccountFooter />);
		fireEvent.click(screen.getByRole("button", { name: "账户" }));
		act(() => useContextMenuStore.getState().menu?.groups[0]?.[0]?.onSelect());
		act(() => useContextMenuStore.getState().prompt?.onSubmit("  洋伟  "));
		expect(useSidebarPrefs.getState().nickname).toBe("洋伟");
		expect(screen.getByTestId("v2-account").textContent).toContain("洋");
	});

	it("flags an available update next to the version", () => {
		useUpdateStore.setState({ state: { phase: "available", version: "0.34.0", manual: false } });
		render(<AccountFooter />);
		expect(screen.getByTestId("v2-account").textContent).toContain("有新版本");
	});
});

describe("account menu", () => {
	it("settings items jump straight to their category", () => {
		const openWith = vi.fn();
		useSettingsStore.setState({ openWith });
		const settingsGroup = buildAccountMenu(null, appInfo, t)[1];
		expect(settingsGroup?.map((i) => i.label)).toEqual(["外观", "模型提供商"]);
		settingsGroup?.[1]?.onSelect();
		expect(openWith).toHaveBeenCalledWith("models");
	});

	it("the update item follows the update state", () => {
		const label = (state: UpdateState | null) => updateMenuItem(state, appInfo, t).label;
		expect(label(null)).toBe("检查更新");
		expect(updateMenuItem({ phase: "checking" }, appInfo, t).disabled).toBe(true);
		expect(label({ phase: "available", version: "0.34.0", manual: false })).toBe("下载新版本 v0.34.0");
		expect(label({ phase: "downloading", version: "0.34.0", percent: 41.6 })).toBe("正在下载 42%");
		expect(label({ phase: "downloaded", version: "0.34.0" })).toBe("重启以安装 v0.34.0");

		updateMenuItem({ phase: "available", version: "0.34.0", manual: true }, appInfo, t).onSelect();
		expect(pi.openExternal).toHaveBeenCalledWith("https://github.com/x/drone/releases/tag/v0.34.0");
		updateMenuItem(null, appInfo, t).onSelect();
		expect(pi.checkForUpdates).toHaveBeenCalledOnce();
	});

	it("estimates the menu height for placing it above the button", () => {
		expect(accountMenuHeight([[{ id: "a", label: "a", onSelect: () => undefined }]])).toBe(40);
	});

	it("validates a stored nickname at the storage boundary", () => {
		expect(parseSidebarPrefs(JSON.stringify({ nickname: 3 })).nickname).toBe("");
		expect(parseSidebarPrefs(JSON.stringify({ nickname: ` ${"长".repeat(60)} ` })).nickname).toHaveLength(40);
	});
});
