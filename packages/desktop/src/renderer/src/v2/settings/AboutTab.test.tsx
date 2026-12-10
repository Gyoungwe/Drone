// @vitest-environment jsdom
import {
	type AntigravityUpdateResult,
	type AppInfo,
	DEFAULT_DESKTOP_PREFS,
	type HomebrewUpgradeResult,
	type RuntimeEnvironmentStatus,
} from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLanguage, useI18nStore } from "../../i18n";
import { useDesktopPrefsStore } from "../../stores/desktop-prefs";
import { useUpdateStore } from "../../stores/update";
import { AboutTab } from "./AboutTab";

const piMock = vi.hoisted(() => ({
	getAppInfo: vi.fn<() => Promise<AppInfo>>(),
	getRuntimeEnvironmentStatus: vi.fn<() => Promise<RuntimeEnvironmentStatus>>(),
	updateAntigravityRuntime: vi.fn<() => Promise<AntigravityUpdateResult>>(),
	upgradeHomebrewShell: vi.fn<() => Promise<HomebrewUpgradeResult>>(),
	installUpdate: vi.fn<() => Promise<void>>(),
	openExternal: vi.fn<(url: string) => Promise<void>>(),
	loadUiState: vi.fn(),
	saveUiState: vi.fn(),
}));

vi.mock("../../api", () => ({
	getPi: () => piMock,
}));

const sampleAppInfo: AppInfo = {
	name: "Drone",
	version: "0.35.2",
	shellVersion: "0.35.0",
	coreSource: "hot-slot",
	shellAbi: "electron-45-abi-143-ssh2-1.17.0",
	electron: "43.3.0",
	chrome: "150.0.0",
	node: "22.23.0",
	platform: "darwin",
	arch: "arm64",
	repoUrl: "https://github.com/Gyoungwe/Drone",
};

const sampleEnv: RuntimeEnvironmentStatus = {
	piSdkVersion: "1.9.0",
	piCliVersion: "1.8.0",
	antigravity: {
		installed: true,
		source: "agy-cli",
		version: "1.5.23",
		loggedIn: true,
		account: "wimerdebrie@gmail.com",
		authMode: "local-cli",
	},
};

beforeEach(async () => {
	await Promise.all([loadLanguage("zh"), loadLanguage("en")]);
	useI18nStore.setState({ language: "zh" });
	useUpdateStore.setState({ state: null });
	useDesktopPrefsStore.setState({ prefs: DEFAULT_DESKTOP_PREFS });
	piMock.getAppInfo.mockReset().mockResolvedValue(sampleAppInfo);
	piMock.getRuntimeEnvironmentStatus.mockReset().mockResolvedValue(sampleEnv);
	piMock.updateAntigravityRuntime.mockReset();
	piMock.upgradeHomebrewShell.mockReset();
	piMock.installUpdate.mockReset().mockResolvedValue(undefined);
	piMock.openExternal.mockReset().mockResolvedValue(undefined);
	piMock.loadUiState.mockReset().mockResolvedValue(null);
	piMock.saveUiState.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
	cleanup();
});

describe("V2 AboutTab", () => {
	it("shows Pi SDK 1.9.0 + local CLI and local agy 1.5.23 with signed-in Google account", async () => {
		render(<AboutTab />);

		await waitFor(() => {
			expect(screen.getByTestId("v2-about-pi-kernel").textContent).toContain("Pi SDK 1.9.0");
		});
		const piRow = screen.getByTestId("v2-about-pi-kernel");
		expect(piRow.textContent).toContain("本机 CLI 1.8.0");
		expect(piRow.textContent).toContain("SDK v1.9.0");

		const agyRow = screen.getByTestId("v2-about-antigravity");
		expect(agyRow.textContent).toContain("agy 1.5.23");
		expect(agyRow.textContent).toContain("已登录 wimerdebrie@gmail.com");
	});

	it("runs manual update and refreshes runtime status on success", async () => {
		piMock.updateAntigravityRuntime.mockResolvedValue({
			ok: true,
			updated: true,
			version: "1.5.24",
			message: "已更新至 agy 1.5.24",
		});
		piMock.getRuntimeEnvironmentStatus.mockResolvedValueOnce(sampleEnv).mockResolvedValueOnce({
			...sampleEnv,
			antigravity: { ...sampleEnv.antigravity, version: "1.5.24" },
		});

		render(<AboutTab />);
		await waitFor(() => {
			expect(screen.getByTestId("v2-about-antigravity").textContent).toContain("agy 1.5.23");
		});

		fireEvent.click(screen.getByRole("button", { name: "检查并更新" }));

		await waitFor(() => {
			expect(screen.getByRole("status").textContent).toBe("已更新至 agy 1.5.24");
		});
		expect(piMock.updateAntigravityRuntime).toHaveBeenCalledTimes(1);
		expect(piMock.getRuntimeEnvironmentStatus).toHaveBeenCalledTimes(2);
		expect(screen.getByTestId("v2-about-antigravity").textContent).toContain("agy 1.5.24");
	});

	it("shows website download button when self-update returns downloadUrl", async () => {
		const downloadUrl = "https://antigravity.google/download";
		piMock.updateAntigravityRuntime.mockResolvedValue({
			ok: false,
			updated: false,
			version: "1.5.23",
			message: "当前安装渠道需从官网安装包更新",
			downloadUrl,
		});

		render(<AboutTab />);
		await waitFor(() => {
			expect(screen.getByTestId("v2-about-antigravity").textContent).toContain("agy 1.5.23");
		});

		fireEvent.click(screen.getByRole("button", { name: "检查并更新" }));

		const downloadBtn = await screen.findByRole("button", { name: "前往官网下载" });
		expect(screen.getByRole("status").textContent).toContain("官网安装包");

		fireEvent.click(downloadBtn);
		expect(piMock.openExternal).toHaveBeenCalledWith(downloadUrl);
	});
});

describe("V2 AboutTab core-update version and auto-restart switch", () => {
	it("renders dual core/shell versions, staged core-update hint, and persists autoRestartCoreUpdate toggle", async () => {
		useUpdateStore.setState({
			state: { phase: "downloaded", version: "0.35.3", kind: "core", autoRestartPending: true },
		});
		render(<AboutTab />);

		await waitFor(() => {
			expect(screen.getByTestId("v2-about-version").textContent).toContain("Drone 核心 0.35.2（热更新）");
		});
		expect(screen.getByTestId("v2-about-version").textContent).toContain("壳体 v0.35.0");
		expect(screen.getByRole("button", { name: "重启以启用 v0.35.3" })).toBeTruthy();
		expect(screen.getByTestId("v2-about-core-ready-hint").textContent).toContain("空闲时将自动后台重启生效");

		const toggle = screen.getByRole("switch", { name: "核心更新空闲自动重启" });
		expect(toggle.getAttribute("aria-checked")).toBe("true");
		fireEvent.click(toggle);

		expect(toggle.getAttribute("aria-checked")).toBe("false");
		expect(screen.getByTestId("v2-about-core-ready-hint").textContent).toContain("下次退出重开时生效");
		expect(useDesktopPrefsStore.getState().prefs.autoRestartCoreUpdate).toBe(false);
		expect(piMock.saveUiState).toHaveBeenCalledWith({
			desktop: expect.objectContaining({ autoRestartCoreUpdate: false }),
		});
	});
});

describe("V2 AboutTab concurrency and security", () => {
	it("blocks same-tick double-click re-entry, ignores untrusted downloadUrl, and drops stale env refresh", async () => {
		let resolveInitialEnv: ((value: RuntimeEnvironmentStatus) => void) | undefined;
		let resolveUpdate: ((value: AntigravityUpdateResult) => void) | undefined;
		piMock.getRuntimeEnvironmentStatus
			.mockImplementationOnce(
				() =>
					new Promise<RuntimeEnvironmentStatus>((resolve) => {
						resolveInitialEnv = resolve;
					}),
			)
			.mockResolvedValueOnce({
				...sampleEnv,
				antigravity: { ...sampleEnv.antigravity, version: "1.5.24" },
			});
		piMock.updateAntigravityRuntime.mockImplementation(
			() =>
				new Promise<AntigravityUpdateResult>((resolve) => {
					resolveUpdate = resolve;
				}),
		);

		render(<AboutTab />);
		const updateBtn = screen.getByRole("button", { name: "检查并更新" });
		fireEvent.click(updateBtn);
		fireEvent.click(updateBtn);
		expect(piMock.updateAntigravityRuntime).toHaveBeenCalledTimes(1);

		resolveUpdate?.({
			ok: false,
			updated: false,
			version: "1.5.24",
			message: "更新失败",
			downloadUrl: "javascript:alert(1)",
		});
		await waitFor(() => {
			expect(screen.getByTestId("v2-about-antigravity").textContent).toContain("agy 1.5.24");
		});
		expect(screen.queryByRole("button", { name: "前往官网下载" })).toBeNull();

		// Stale initial status resolving late must not overwrite newer version 1.5.24.
		resolveInitialEnv?.(sampleEnv);
		await new Promise((r) => setTimeout(r, 20));
		expect(screen.getByTestId("v2-about-antigravity").textContent).toContain("agy 1.5.24");
	});
});

describe("V2 AboutTab three-group IA and Homebrew one-click upgrade", () => {
	it("renders three semantic groups and hides Homebrew row on non-macOS", async () => {
		piMock.getAppInfo.mockResolvedValueOnce({ ...sampleAppInfo, platform: "linux", arch: "x64" });
		render(<AboutTab />);

		await waitFor(() => {
			expect(screen.getByTestId("v2-about-version").textContent).toContain("linux-x64");
		});
		expect(screen.getByText("应用更新")).toBeTruthy();
		expect(screen.getByText("运行环境")).toBeTruthy();
		expect(screen.getByText("关于与隐私")).toBeTruthy();
		expect(screen.queryByTestId("v2-about-homebrew")).toBeNull();
	});

	it("runs one-click Homebrew upgrade on macOS and offers restart when needsRestart is true", async () => {
		let resolveUpgrade: ((value: HomebrewUpgradeResult) => void) | undefined;
		piMock.upgradeHomebrewShell.mockImplementation(
			() =>
				new Promise<HomebrewUpgradeResult>((resolve) => {
					resolveUpgrade = resolve;
				}),
		);

		render(<AboutTab />);
		const upgradeBtn = await screen.findByRole("button", { name: "一键升级" });
		fireEvent.click(upgradeBtn);
		fireEvent.click(upgradeBtn);
		expect(piMock.upgradeHomebrewShell).toHaveBeenCalledTimes(1);
		expect(screen.getByRole("button", { name: "升级中…" }).hasAttribute("disabled")).toBe(true);

		resolveUpgrade?.({
			ok: true,
			updated: true,
			needsRestart: true,
			message: "壳体已通过 Homebrew 升级完成，重启应用即可生效",
		});

		const restartBtn = await screen.findByRole("button", { name: "立即重启" });
		expect(screen.getByTestId("v2-about-homebrew-status").textContent).toContain("重启应用即可生效");

		fireEvent.click(restartBtn);
		await waitFor(() => {
			expect(piMock.installUpdate).toHaveBeenCalledTimes(1);
		});
	});

	it("shows download button only for trusted GitHub releaseUrl on Homebrew failure", async () => {
		const releaseUrl = "https://github.com/Gyoungwe/Drone/releases/latest";
		piMock.upgradeHomebrewShell.mockResolvedValueOnce({
			ok: false,
			updated: false,
			needsRestart: false,
			message: "未检测到 Homebrew",
			releaseUrl,
		});

		render(<AboutTab />);
		fireEvent.click(await screen.findByRole("button", { name: "一键升级" }));

		const downloadBtn = await screen.findByRole("button", { name: "前往下载" });
		fireEvent.click(downloadBtn);
		expect(piMock.openExternal).toHaveBeenCalledWith(releaseUrl);

		piMock.upgradeHomebrewShell.mockResolvedValueOnce({
			ok: false,
			updated: false,
			needsRestart: false,
			message: "失败",
			releaseUrl: "https://evil.example/Gyoungwe/Drone/releases/latest",
		});
		fireEvent.click(screen.getByRole("button", { name: "一键升级" }));
		await waitFor(() => {
			expect(screen.getByTestId("v2-about-homebrew-status").textContent).toBe("失败");
		});
		expect(screen.queryByRole("button", { name: "前往下载" })).toBeNull();
	});
});
