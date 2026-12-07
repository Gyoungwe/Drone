// @vitest-environment jsdom
import {
	DEFAULT_DECISION_POINTS,
	type DecisionCorpusClearResult,
	type DecisionCorpusExportResult,
	type DecisionCorpusStats,
	type DecisionModelConnectionResult,
	type DecisionModelSettings,
} from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { DecisionModelSection } from "./DecisionModelSection";
import { useJevSettingsFocus } from "./jev-focus-store";

const { piMock, askConfirmMock } = vi.hoisted(() => ({
	piMock: {
		getDecisionModelSettings: vi.fn<() => Promise<DecisionModelSettings>>(),
		saveDecisionModelSettings: vi.fn<(input: unknown) => Promise<DecisionModelSettings>>(),
		setDecisionModelApiKey: vi.fn<(key: string) => Promise<DecisionModelSettings>>(),
		clearDecisionModelApiKey: vi.fn<() => Promise<DecisionModelSettings>>(),
		testDecisionModelConnection: vi.fn<() => Promise<DecisionModelConnectionResult>>(),
		getDecisionCorpusStats: vi.fn<() => Promise<DecisionCorpusStats>>(),
		exportDecisionCorpus: vi.fn<(mode: string) => Promise<DecisionCorpusExportResult>>(),
		clearDecisionCorpus: vi.fn<() => Promise<DecisionCorpusClearResult>>(),
	},
	askConfirmMock: vi.fn<() => Promise<boolean>>(),
}));

vi.mock("../../api", () => ({ getPi: () => piMock }));
vi.mock("../confirm-store", () => ({ askConfirm: () => askConfirmMock() }));

const allPoints = { ...DEFAULT_DECISION_POINTS };
const baseSettings: DecisionModelSettings = {
	enabled: false,
	points: allPoints,
	apiKeySet: false,
	corpusCaptureEnabled: false,
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useJevSettingsFocus.setState({ pendingSeq: 0 });
	vi.clearAllMocks();
	piMock.getDecisionModelSettings.mockResolvedValue(baseSettings);
	piMock.getDecisionCorpusStats.mockResolvedValue({
		total: 0,
		withTeacher: 0,
		withOutcome: 0,
		byQuestion: {},
	});
	askConfirmMock.mockResolvedValue(true);
});

afterEach(() => {
	cleanup();
});

describe("DecisionModelSection", () => {
	it("defaults to collapsed compact single row and expands to show key-only UI and 6 switchable points", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({
			enabled: true,
			points: { ...allPoints, routineScreening: false },
			apiKeySet: true,
			corpusCaptureEnabled: false,
			resolvedModel: "jev-1.14.0",
		});
		render(<DecisionModelSection />);
		await waitFor(() => {
			expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain(
				"已启用 · jev-1.14.0 · 5/6 项开启",
			);
		});
		expect(screen.queryByTestId("v2-dm-panel")).toBeNull();
		expect(screen.getByTestId("v2-dm-master-switch").getAttribute("aria-checked")).toBe("true");

		fireEvent.click(screen.getByTestId("v2-dm-expand-btn"));
		expect(screen.getByTestId("v2-dm-panel")).toBeTruthy();
		expect(screen.getByTestId("v2-dm-key-status").textContent).toContain("密钥已保存");
		expect(screen.getByTestId("v2-dm-point-catalogClassify").getAttribute("aria-checked")).toBe("true");
		expect(screen.getByTestId("v2-dm-point-turnRouting").getAttribute("aria-checked")).toBe("true");
		expect(screen.getByTestId("v2-dm-point-routineScreening").getAttribute("aria-checked")).toBe("false");
		expect(screen.getByTestId("v2-dm-point-recallGate").getAttribute("aria-checked")).toBe("true");
		expect(screen.getByTestId("v2-dm-point-recallRerank").getAttribute("aria-checked")).toBe("true");
		expect(screen.getByTestId("v2-dm-point-memoryWriteGate").getAttribute("aria-checked")).toBe("true");
		expect(screen.getByTestId("v2-dm-corpus-switch").getAttribute("aria-checked")).toBe("false");
	});

	it("auto-expands when opened via useJevSettingsFocus and toggles individual point switches", async () => {
		useJevSettingsFocus.getState().requestExpand();
		piMock.getDecisionModelSettings.mockResolvedValue({
			enabled: false,
			points: allPoints,
			apiKeySet: true,
			corpusCaptureEnabled: false,
		});
		piMock.saveDecisionModelSettings.mockResolvedValue({
			enabled: false,
			points: { ...allPoints, turnRouting: false },
			apiKeySet: true,
			corpusCaptureEnabled: false,
		});

		const { unmount } = render(<DecisionModelSection />);
		await waitFor(() => expect(screen.getByTestId("v2-dm-panel")).toBeTruthy());
		expect(useJevSettingsFocus.getState().pendingSeq).toBe(0);
		expect(screen.getByTestId("v2-dm-points-inactive-note").textContent).toContain("开启总开关后生效");

		fireEvent.click(screen.getByTestId("v2-dm-point-turnRouting"));
		await waitFor(() => {
			expect(piMock.saveDecisionModelSettings).toHaveBeenCalledWith({
				enabled: false,
				points: { ...allPoints, turnRouting: false },
			});
			expect(screen.getByTestId("v2-dm-point-turnRouting").getAttribute("aria-checked")).toBe("false");
		});

		unmount();
		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(2));
		expect(screen.queryByTestId("v2-dm-panel")).toBeNull();
	});
});

describe("DecisionModelSection key save & master toggle", () => {
	it("saves API key, resets masked visibility, and automatically runs a connection probe", async () => {
		piMock.setDecisionModelApiKey.mockResolvedValue({
			enabled: true,
			points: allPoints,
			apiKeySet: true,
			corpusCaptureEnabled: false,
		});
		piMock.testDecisionModelConnection.mockResolvedValue({
			ok: true,
			enabled: true,
			latencyMs: 38,
			model: "jev-1.14.2",
		});

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByTestId("v2-dm-expand-btn"));

		fireEvent.click(screen.getByRole("button", { name: "显示密钥" }));
		expect((screen.getByTestId("v2-dm-key-input") as HTMLInputElement).type).toBe("text");
		fireEvent.change(screen.getByTestId("v2-dm-key-input"), { target: { value: "ts_live_12345" } });
		fireEvent.click(screen.getByTestId("v2-dm-save-key"));

		await waitFor(() => {
			expect(screen.getByTestId("v2-dm-test-ok").textContent).toContain("jev-1.14.2");
		});
		expect(piMock.setDecisionModelApiKey).toHaveBeenCalledWith("ts_live_12345");
		expect(piMock.testDecisionModelConnection).toHaveBeenCalledTimes(1);
		expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain("已启用 · jev-1.14.2 · 6/6 项开启");
		expect((screen.getByTestId("v2-dm-key-input") as HTMLInputElement).value).toBe("");
		expect((screen.getByTestId("v2-dm-key-input") as HTMLInputElement).type).toBe("password");
	});

	it("toggles enabled state with the narrowed contract payload", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({
			enabled: false,
			points: allPoints,
			apiKeySet: true,
			corpusCaptureEnabled: false,
		});
		piMock.saveDecisionModelSettings.mockResolvedValue({
			enabled: true,
			points: allPoints,
			apiKeySet: true,
			corpusCaptureEnabled: false,
		});

		render(<DecisionModelSection />);
		await waitFor(() => expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain("已关闭"));

		fireEvent.click(screen.getByTestId("v2-dm-master-switch"));
		await waitFor(() => {
			expect(piMock.saveDecisionModelSettings).toHaveBeenCalledWith({ enabled: true });
			expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain(
				"已启用 · jev-latest · 6/6 项开启",
			);
		});
	});
});

describe("DecisionModelSection key clear & manual probe", () => {
	it("clears the saved API key after confirmation", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({
			enabled: true,
			points: allPoints,
			apiKeySet: true,
			corpusCaptureEnabled: false,
			resolvedModel: "jev-1.14.0",
		});
		piMock.clearDecisionModelApiKey.mockResolvedValue({
			enabled: true,
			points: allPoints,
			apiKeySet: false,
			corpusCaptureEnabled: false,
		});

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByTestId("v2-dm-expand-btn"));
		await waitFor(() => expect(screen.getByTestId("v2-dm-clear-key")).toBeTruthy());

		fireEvent.click(screen.getByTestId("v2-dm-clear-key"));
		await waitFor(() => {
			expect(piMock.clearDecisionModelApiKey).toHaveBeenCalledTimes(1);
			expect(screen.getByTestId("v2-dm-key-status").textContent).toContain("尚未保存 API 密钥");
		});
	});

	it("renders active state, resolved model and latency on manual connection test, and reason on failure", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({
			enabled: false,
			points: allPoints,
			apiKeySet: true,
			corpusCaptureEnabled: false,
		});
		piMock.testDecisionModelConnection
			.mockResolvedValueOnce({ ok: true, enabled: false, latencyMs: 42, model: "jev-1.14.0" })
			.mockResolvedValueOnce({ ok: false, enabled: false, latencyMs: 1500, reason: "timeout" });

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByTestId("v2-dm-expand-btn"));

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
});

describe("DecisionModelSection stale probe discard", () => {
	it("discards stale in-flight connection probe results when toggling enabled state", async () => {
		let resolveProbe: ((value: DecisionModelConnectionResult) => void) | undefined;
		piMock.getDecisionModelSettings.mockResolvedValue({
			enabled: false,
			points: allPoints,
			apiKeySet: true,
			corpusCaptureEnabled: false,
		});
		piMock.testDecisionModelConnection.mockImplementation(
			() =>
				new Promise<DecisionModelConnectionResult>((resolve) => {
					resolveProbe = resolve;
				}),
		);
		piMock.saveDecisionModelSettings.mockResolvedValue({
			enabled: true,
			points: allPoints,
			apiKeySet: true,
			corpusCaptureEnabled: false,
		});

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByTestId("v2-dm-expand-btn"));

		fireEvent.click(screen.getByTestId("v2-dm-test-btn"));
		fireEvent.click(screen.getByTestId("v2-dm-master-switch"));
		await waitFor(() => {
			expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain(
				"已启用 · jev-latest · 6/6 项开启",
			);
		});

		resolveProbe?.({ ok: true, enabled: false, latencyMs: 50, model: "jev-1.13.0" });
		await Promise.resolve();
		await Promise.resolve();
		expect(screen.queryByTestId("v2-dm-test-ok")).toBeNull();
		expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain("已启用 · jev-latest · 6/6 项开启");
	});
});

describe("DecisionModelSection available models picker", () => {
	it("shows auto-latest and concrete model pills, switches selectedModel, and updates header chip", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({
			enabled: true,
			points: allPoints,
			apiKeySet: true,
			corpusCaptureEnabled: false,
			resolvedModel: "jev-1.14.0",
			availableModels: ["jev-1.14.0", "jev-preview"],
		});
		piMock.saveDecisionModelSettings
			.mockResolvedValueOnce({
				enabled: true,
				points: allPoints,
				apiKeySet: true,
				corpusCaptureEnabled: false,
				resolvedModel: "jev-1.14.0",
				selectedModel: "jev-preview",
				availableModels: ["jev-1.14.0", "jev-preview"],
			})
			.mockResolvedValueOnce({
				enabled: true,
				points: allPoints,
				apiKeySet: true,
				corpusCaptureEnabled: false,
				resolvedModel: "jev-1.14.0",
				availableModels: ["jev-1.14.0", "jev-preview"],
			});

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByTestId("v2-dm-expand-btn"));

		expect(screen.getByTestId("v2-dm-models-row")).toBeTruthy();
		expect(screen.getByTestId("v2-dm-model-jev-latest").textContent).toContain("自动最新（jev-1.14.0）");
		expect(
			screen.getByTestId("v2-dm-model-jev-latest").closest('[role="radio"]')?.getAttribute("aria-checked"),
		).toBe("true");
		expect(
			screen.getByTestId("v2-dm-model-jev-preview").closest('[role="radio"]')?.getAttribute("aria-checked"),
		).toBe("false");

		fireEvent.click(screen.getByTestId("v2-dm-model-jev-preview"));
		await waitFor(() => {
			expect(piMock.saveDecisionModelSettings).toHaveBeenCalledWith({
				enabled: true,
				selectedModel: "jev-preview",
			});
			expect(
				screen.getByTestId("v2-dm-model-jev-preview").closest('[role="radio"]')?.getAttribute("aria-checked"),
			).toBe("true");
			expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain(
				"已启用 · jev-preview · 6/6 项开启",
			);
		});

		fireEvent.click(screen.getByTestId("v2-dm-model-jev-latest"));
		await waitFor(() => {
			expect(piMock.saveDecisionModelSettings).toHaveBeenLastCalledWith({
				enabled: true,
				selectedModel: "jev-latest",
			});
			expect(
				screen.getByTestId("v2-dm-model-jev-latest").closest('[role="radio"]')?.getAttribute("aria-checked"),
			).toBe("true");
			expect(screen.getByTestId("v2-dm-enable-row").textContent).toContain(
				"已启用 · jev-1.14.0 · 6/6 项开启",
			);
		});
	});
});

describe("DecisionModelSection available models refresh", () => {
	it("shows empty hint when models not yet fetched and populates pills after refresh", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({
			enabled: true,
			points: allPoints,
			apiKeySet: true,
			corpusCaptureEnabled: false,
		});
		piMock.testDecisionModelConnection.mockResolvedValue({
			ok: true,
			enabled: true,
			latencyMs: 36,
			model: "jev-1.15.0",
			availableModels: ["jev-1.15.0", "jev-preview"],
		});

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByTestId("v2-dm-expand-btn"));

		expect(screen.getByTestId("v2-dm-models-empty").textContent).toContain(
			"点击测试连接或刷新以拉取可用模型",
		);
		fireEvent.click(screen.getByTestId("v2-dm-refresh-models"));

		await waitFor(() => {
			expect(piMock.testDecisionModelConnection).toHaveBeenCalledTimes(1);
			expect(screen.getByTestId("v2-dm-model-jev-1.15.0")).toBeTruthy();
			expect(screen.getByTestId("v2-dm-model-jev-preview")).toBeTruthy();
			expect(screen.queryByTestId("v2-dm-models-empty")).toBeNull();
		});
	});
});
