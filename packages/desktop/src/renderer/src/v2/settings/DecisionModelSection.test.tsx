// @vitest-environment jsdom
import type { DecisionModelConnectionResult, DecisionModelSettings } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { DecisionModelSection } from "./DecisionModelSection";

vi.stubGlobal("React", React);

const { piMock, askConfirmMock } = vi.hoisted(() => ({
	piMock: {
		getDecisionModelSettings: vi.fn<() => Promise<DecisionModelSettings>>(),
		saveDecisionModelSettings: vi.fn<(input: unknown) => Promise<DecisionModelSettings>>(),
		setDecisionModelApiKey: vi.fn<(key: string) => Promise<DecisionModelSettings>>(),
		clearDecisionModelApiKey: vi.fn<() => Promise<DecisionModelSettings>>(),
		testDecisionModelConnection: vi.fn<() => Promise<DecisionModelConnectionResult>>(),
	},
	askConfirmMock: vi.fn<() => Promise<boolean>>(),
}));

vi.mock("../../api", () => ({ getPi: () => piMock }));
vi.mock("../confirm-store", () => ({ askConfirm: () => askConfirmMock() }));

const baseSettings: DecisionModelSettings = {
	enabled: false,
	apiKeySet: false,
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	vi.clearAllMocks();
	piMock.getDecisionModelSettings.mockResolvedValue(baseSettings);
	askConfirmMock.mockResolvedValue(true);
});

afterEach(() => {
	cleanup();
});

describe("DecisionModelSection", () => {
	it("loads initial settings, renders key-only UI without endpoint inputs, and lists the 3 research usage points", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({
			enabled: true,
			apiKeySet: true,
			resolvedModel: "jev-1.14.0",
		});
		render(<DecisionModelSection />);
		await waitFor(() => {
			expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain("已启用 · jev-1.14.0");
		});
		expect(screen.getByTestId("v2-dm-key-status").textContent).toContain("密钥已保存");
		expect(screen.queryByTestId("v2-dm-base-url")).toBeNull();
		expect(screen.queryByTestId("v2-dm-model")).toBeNull();
		expect(screen.queryByTestId("v2-dm-timeout")).toBeNull();
		const usage = screen.getByTestId("v2-dm-usage-points").textContent ?? "";
		expect(usage).toContain("科研工具与技能目录自动归类");
		expect(usage).toContain("疑难提问的科研意图路由与专科角色建议");
		expect(usage).toContain("定时例行科研巡检的价值筛选");
		expect(usage).not.toContain("命令权限拦截");
	});

	it("saves API key, resets masked visibility, and automatically runs a connection probe", async () => {
		piMock.setDecisionModelApiKey.mockResolvedValue({ enabled: true, apiKeySet: true });
		piMock.testDecisionModelConnection.mockResolvedValue({
			ok: true,
			enabled: true,
			latencyMs: 38,
			model: "jev-1.14.2",
		});

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));

		fireEvent.click(screen.getByRole("button", { name: "显示密钥" }));
		expect((screen.getByTestId("v2-dm-key-input") as HTMLInputElement).type).toBe("text");
		fireEvent.change(screen.getByTestId("v2-dm-key-input"), { target: { value: "ts_live_12345" } });
		fireEvent.click(screen.getByTestId("v2-dm-save-key"));

		await waitFor(() => {
			expect(screen.getByTestId("v2-dm-test-ok").textContent).toContain("jev-1.14.2");
		});
		expect(piMock.setDecisionModelApiKey).toHaveBeenCalledWith("ts_live_12345");
		expect(piMock.testDecisionModelConnection).toHaveBeenCalledTimes(1);
		expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain("已启用 · jev-1.14.2");
		expect((screen.getByTestId("v2-dm-key-input") as HTMLInputElement).value).toBe("");
		expect((screen.getByTestId("v2-dm-key-input") as HTMLInputElement).type).toBe("password");
	});

	it("toggles enabled state with the narrowed contract payload", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({ enabled: false, apiKeySet: true });
		piMock.saveDecisionModelSettings.mockResolvedValue({ enabled: true, apiKeySet: true });

		render(<DecisionModelSection />);
		await waitFor(() => expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain("已关闭"));

		fireEvent.click(screen.getByRole("button", { name: "启用" }));
		await waitFor(() => {
			expect(piMock.saveDecisionModelSettings).toHaveBeenCalledWith({ enabled: true });
			expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain("已启用 · jev-latest");
		});
	});
});

describe("DecisionModelSection key clear & manual probe", () => {
	it("clears the saved API key after confirmation", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({
			enabled: true,
			apiKeySet: true,
			resolvedModel: "jev-1.14.0",
		});
		piMock.clearDecisionModelApiKey.mockResolvedValue({ enabled: true, apiKeySet: false });

		render(<DecisionModelSection />);
		await waitFor(() => expect(screen.getByTestId("v2-dm-clear-key")).toBeTruthy());

		fireEvent.click(screen.getByTestId("v2-dm-clear-key"));
		await waitFor(() => {
			expect(piMock.clearDecisionModelApiKey).toHaveBeenCalledTimes(1);
			expect(screen.getByTestId("v2-dm-key-status").textContent).toContain("尚未保存 API 密钥");
		});
	});

	it("renders active state, resolved model and latency on manual connection test, and reason on failure", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({ enabled: false, apiKeySet: true });
		piMock.testDecisionModelConnection
			.mockResolvedValueOnce({ ok: true, enabled: false, latencyMs: 42, model: "jev-1.14.0" })
			.mockResolvedValueOnce({ ok: false, enabled: false, latencyMs: 1500, reason: "timeout" });

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));

		fireEvent.click(screen.getByTestId("v2-dm-test-btn"));
		await waitFor(() => {
			const okText = screen.getByTestId("v2-dm-test-ok").textContent ?? "";
			expect(okText).toContain("42 ms");
			expect(okText).toContain("jev-1.14.0");
			expect(okText).toContain("已关闭");
		});

		fireEvent.click(screen.getByTestId("v2-dm-test-btn"));
		await waitFor(() => {
			expect(screen.getByTestId("v2-dm-test-fail").textContent).toContain("请求超时");
		});
	});

	it("discards stale in-flight connection probe results when toggling enabled state", async () => {
		let resolveProbe: ((value: DecisionModelConnectionResult) => void) | undefined;
		piMock.getDecisionModelSettings.mockResolvedValue({ enabled: false, apiKeySet: true });
		piMock.testDecisionModelConnection.mockImplementation(
			() =>
				new Promise<DecisionModelConnectionResult>((resolve) => {
					resolveProbe = resolve;
				}),
		);
		piMock.saveDecisionModelSettings.mockResolvedValue({ enabled: true, apiKeySet: true });

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));

		fireEvent.click(screen.getByTestId("v2-dm-test-btn"));
		fireEvent.click(screen.getByRole("button", { name: "启用" }));
		await waitFor(() => {
			expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain("已启用 · jev-latest");
		});

		resolveProbe?.({ ok: true, enabled: false, latencyMs: 50, model: "jev-1.13.0" });
		await Promise.resolve();
		await Promise.resolve();
		expect(screen.queryByTestId("v2-dm-test-ok")).toBeNull();
		expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain("已启用 · jev-latest");
	});
});
