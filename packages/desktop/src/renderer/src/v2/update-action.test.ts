// @vitest-environment jsdom
import type { UpdateState } from "@drone/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { translate } from "../i18n";
import { updateAction } from "./update-action";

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
	checkForUpdates: vi.fn(async () => undefined),
	downloadUpdate: vi.fn(async () => undefined),
	openExternal: vi.fn(async () => undefined),
};
const t = ((key: string, vars?: Record<string, unknown>) =>
	translate("zh", key as never, vars as never)) as Parameters<typeof updateAction>[2];

afterEach(() => {
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

describe("updateAction", () => {
	it("follows the update state: check → download → downloading → restart to install", () => {
		vi.stubGlobal("pi", pi);
		const label = (state: UpdateState | null) => updateAction(state, appInfo, t).label;
		expect(label(null)).toBe("检查更新");
		expect(updateAction({ phase: "checking" }, appInfo, t).disabled).toBe(true);
		expect(label({ phase: "available", version: "0.34.0", manual: false })).toBe("下载新版本 v0.34.0");
		expect(label({ phase: "downloading", version: "0.34.0", percent: 41.6 })).toBe("正在下载 42%");
		expect(label({ phase: "downloaded", version: "0.34.0" })).toBe("重启以安装 v0.34.0");
		expect(label({ phase: "downloaded", version: "0.34.1", kind: "core", autoRestartPending: true })).toBe(
			"重启以启用 v0.34.1",
		);
		expect(label({ phase: "available", version: "0.35.0", manual: true, kind: "shell" })).toBe(
			"下载新安装包 v0.35.0",
		);

		updateAction({ phase: "available", version: "0.34.0", manual: true }, appInfo, t).onSelect();
		expect(pi.openExternal).toHaveBeenCalledWith("https://github.com/x/drone/releases/tag/v0.34.0");
		updateAction(null, appInfo, t).onSelect();
		expect(pi.checkForUpdates).toHaveBeenCalledOnce();
	});
});
