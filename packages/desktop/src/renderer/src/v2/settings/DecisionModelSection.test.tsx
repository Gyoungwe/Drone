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
	baseUrl: "https://api.typesafe.ai/v1/",
	model: "jev-latest",
	timeoutMs: 1500,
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
	it("loads initial settings and displays status chip", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({ ...baseSettings, enabled: true, apiKeySet: false });
		render(<DecisionModelSection />);
		await waitFor(() => {
			expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain("待填密钥");
		});
		expect(screen.getByTestId("v2-dm-key-status").textContent).toContain("尚未保存 API 密钥");
		expect((screen.getByTestId("v2-dm-base-url") as HTMLInputElement).value).toBe(
			"https://api.typesafe.ai/v1/",
		);
	});

	it("saves updated baseUrl before calling setDecisionModelApiKey", async () => {
		const order: string[] = [];
		const nextUrl = "https://jev.lab.example/v1/";
		piMock.saveDecisionModelSettings.mockImplementation(async () => {
			order.push("saveSettings");
			return { ...baseSettings, baseUrl: nextUrl, apiKeySet: false };
		});
		piMock.setDecisionModelApiKey.mockImplementation(async () => {
			order.push("setApiKey");
			return { ...baseSettings, baseUrl: nextUrl, apiKeySet: true };
		});

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));

		fireEvent.change(screen.getByTestId("v2-dm-base-url"), { target: { value: nextUrl } });
		fireEvent.change(screen.getByTestId("v2-dm-key-input"), { target: { value: "ts_live_12345" } });
		fireEvent.click(screen.getByTestId("v2-dm-save-key"));

		await waitFor(() => {
			expect(screen.getByTestId("v2-dm-key-status").textContent).toContain("密钥已保存");
		});
		expect(order).toEqual(["saveSettings", "setApiKey"]);
		expect(piMock.saveDecisionModelSettings).toHaveBeenCalledWith({
			enabled: false,
			baseUrl: nextUrl,
			model: "jev-latest",
			timeoutMs: 1500,
		});
		expect(piMock.setDecisionModelApiKey).toHaveBeenCalledWith("ts_live_12345");
		expect((screen.getByTestId("v2-dm-key-input") as HTMLInputElement).value).toBe("");
	});

	it("clears the saved API key after confirmation", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({ ...baseSettings, enabled: true, apiKeySet: true });
		piMock.clearDecisionModelApiKey.mockResolvedValue({ ...baseSettings, enabled: true, apiKeySet: false });

		render(<DecisionModelSection />);
		await waitFor(() => expect(screen.getByTestId("v2-dm-clear-key")).toBeTruthy());

		fireEvent.click(screen.getByTestId("v2-dm-clear-key"));
		await waitFor(() => {
			expect(piMock.clearDecisionModelApiKey).toHaveBeenCalledTimes(1);
			expect(screen.getByTestId("v2-dm-key-status").textContent).toContain("尚未保存 API 密钥");
		});
	});

	it("renders latency on successful connection test and mapped reason on failure", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({ ...baseSettings, enabled: true, apiKeySet: true });
		piMock.testDecisionModelConnection
			.mockResolvedValueOnce({ ok: true, latencyMs: 42 })
			.mockResolvedValueOnce({ ok: false, latencyMs: 1500, reason: "timeout" });

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));

		fireEvent.click(screen.getByTestId("v2-dm-test-btn"));
		await waitFor(() => {
			expect(screen.getByTestId("v2-dm-test-ok").textContent).toContain("42 ms");
		});

		fireEvent.click(screen.getByTestId("v2-dm-test-btn"));
		await waitFor(() => {
			expect(screen.getByTestId("v2-dm-test-fail").textContent).toContain("请求超时");
		});
	});
});

describe("DecisionModelSection regressions", () => {
	it("preserves unsaved baseUrl draft when toggling enabled and resets key visibility after saving", async () => {
		const draftUrl = "https://custom.jev.example/v1/";
		piMock.saveDecisionModelSettings.mockResolvedValueOnce({ ...baseSettings, enabled: true });
		piMock.saveDecisionModelSettings.mockResolvedValueOnce({
			...baseSettings,
			enabled: true,
			baseUrl: draftUrl,
		});
		piMock.setDecisionModelApiKey.mockResolvedValueOnce({
			...baseSettings,
			enabled: true,
			baseUrl: draftUrl,
			apiKeySet: true,
		});

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));

		fireEvent.change(screen.getByTestId("v2-dm-base-url"), { target: { value: draftUrl } });
		fireEvent.click(screen.getByRole("button", { name: "启用" }));
		await waitFor(() => expect(piMock.saveDecisionModelSettings).toHaveBeenCalledTimes(1));
		expect((screen.getByTestId("v2-dm-base-url") as HTMLInputElement).value).toBe(draftUrl);

		fireEvent.click(screen.getByRole("button", { name: "显示密钥" }));
		expect((screen.getByTestId("v2-dm-key-input") as HTMLInputElement).type).toBe("text");
		fireEvent.change(screen.getByTestId("v2-dm-key-input"), { target: { value: "ts_live_999" } });
		fireEvent.click(screen.getByTestId("v2-dm-save-key"));
		await waitFor(() => expect(piMock.setDecisionModelApiKey).toHaveBeenCalledWith("ts_live_999"));
		expect((screen.getByTestId("v2-dm-key-input") as HTMLInputElement).type).toBe("password");
	});
});
