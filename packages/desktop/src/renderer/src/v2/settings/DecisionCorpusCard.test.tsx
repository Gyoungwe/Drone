// @vitest-environment jsdom
import {
	DEFAULT_DECISION_POINTS,
	type DecisionCorpusClearResult,
	type DecisionCorpusExportResult,
	type DecisionCorpusStats,
	type DecisionModelSettings,
} from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useToastsStore } from "../../stores/toasts";
import { DecisionModelSection } from "./DecisionModelSection";
import { useJevSettingsFocus } from "./jev-focus-store";

const { piMock } = vi.hoisted(() => ({
	piMock: {
		getDecisionModelSettings: vi.fn<() => Promise<DecisionModelSettings>>(),
		saveDecisionModelSettings: vi.fn<(input: unknown) => Promise<DecisionModelSettings>>(),
		setDecisionModelApiKey: vi.fn(),
		clearDecisionModelApiKey: vi.fn(),
		testDecisionModelConnection: vi.fn(),
		getDecisionCorpusStats: vi.fn<() => Promise<DecisionCorpusStats>>(),
		exportDecisionCorpus: vi.fn<(mode: string) => Promise<DecisionCorpusExportResult>>(),
		clearDecisionCorpus: vi.fn<() => Promise<DecisionCorpusClearResult>>(),
	},
}));

vi.mock("../../api", () => ({ getPi: () => piMock }));

const allPoints = { ...DEFAULT_DECISION_POINTS };

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useToastsStore.setState({ toasts: [] });
	useJevSettingsFocus.setState({ pendingSeq: 0 });
	vi.clearAllMocks();
});

afterEach(() => {
	cleanup();
});

describe("DecisionCorpusCard inside DecisionModelSection", () => {
	it("toggles corpus capture, shows stats, exports all/clean-open JSONL, and clears via EditorialModal", async () => {
		piMock.getDecisionModelSettings.mockResolvedValue({
			enabled: true,
			points: allPoints,
			apiKeySet: true,
			corpusCaptureEnabled: false,
		});
		piMock.saveDecisionModelSettings.mockResolvedValue({
			enabled: true,
			points: allPoints,
			apiKeySet: true,
			corpusCaptureEnabled: true,
		});
		piMock.getDecisionCorpusStats.mockResolvedValue({
			total: 18,
			withTeacher: 6,
			withOutcome: 14,
			byQuestion: { "recall-gate.v1": 10, "memory-write-gate.v1": 8 },
		});
		piMock.exportDecisionCorpus.mockResolvedValue({
			canceled: false,
			path: "/tmp/out.jsonl",
			count: 14,
			mode: "clean-open",
		});
		piMock.clearDecisionCorpus.mockResolvedValue({ cleared: 18 });

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByTestId("v2-dm-expand-btn"));

		await waitFor(() => {
			expect(screen.getByTestId("v2-dm-corpus-total").textContent).toContain("18");
			expect(screen.getByTestId("v2-dm-corpus-teacher").textContent).toContain("6");
			expect(screen.getByTestId("v2-dm-corpus-outcome").textContent).toContain("14");
		});

		fireEvent.click(screen.getByTestId("v2-dm-corpus-switch"));
		await waitFor(() => {
			expect(piMock.saveDecisionModelSettings).toHaveBeenCalledWith({
				enabled: true,
				corpusCaptureEnabled: true,
			});
		});

		fireEvent.click(screen.getByTestId("v2-dm-corpus-export-clean"));
		await waitFor(() => {
			expect(piMock.exportDecisionCorpus).toHaveBeenCalledWith("clean-open");
		});
		const exportToast = useToastsStore.getState().toasts.at(-1);
		expect(exportToast?.detail).toContain("14");
		expect(exportToast?.detail).not.toContain("{count}");

		fireEvent.click(screen.getByTestId("v2-dm-corpus-clear"));
		await waitFor(() => expect(screen.getByTestId("v2-dm-corpus-clear-modal")).toBeTruthy());
		fireEvent.click(screen.getByTestId("v2-dm-corpus-clear-confirm"));
		await waitFor(() => {
			expect(piMock.clearDecisionCorpus).toHaveBeenCalledTimes(1);
			expect(screen.getByTestId("v2-dm-corpus-total").textContent).toContain("0");
		});
		const clearToast = useToastsStore.getState().toasts.at(-1);
		expect(clearToast?.detail).toContain("18");
		expect(clearToast?.detail).not.toContain("{count}");
	});
});
