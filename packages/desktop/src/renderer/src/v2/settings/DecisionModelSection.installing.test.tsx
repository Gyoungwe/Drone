// @vitest-environment jsdom
import { DEFAULT_DECISION_POINTS, type DecisionModelSettings, type LocalLayaStatusView } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useMobileNavStore } from "../mobile/use-mobile-layout";
import { DecisionModelSection } from "./DecisionModelSection";

const { piMock } = vi.hoisted(() => ({
	piMock: {
		getDecisionModelSettings: vi.fn<() => Promise<DecisionModelSettings>>(),
		saveDecisionModelSettings: vi.fn<(input: unknown) => Promise<DecisionModelSettings>>(),
		testDecisionModelConnection: vi.fn(),
		getDecisionCorpusStats: vi.fn(),
		installLocalLayaModel: vi.fn<() => Promise<LocalLayaStatusView>>(),
		cancelLocalLayaInstall: vi.fn<() => Promise<void>>(),
		importLocalLayaModel: vi.fn<() => Promise<LocalLayaStatusView>>(),
		uninstallLocalLayaModel: vi.fn<() => Promise<LocalLayaStatusView>>(),
		onLocalLayaProgress: vi.fn<(cb: (status: LocalLayaStatusView) => void) => () => void>(),
	},
}));

vi.mock("../../api", () => ({ getPi: () => piMock }));

const MB = 1024 * 1024;

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useMobileNavStore.setState({ forcedPreview: false });
	vi.clearAllMocks();
	piMock.onLocalLayaProgress.mockReturnValue(() => undefined);
	piMock.getDecisionCorpusStats.mockResolvedValue({
		total: 0,
		withTeacher: 0,
		withOutcome: 0,
		byQuestion: {},
	});
});

afterEach(cleanup);

describe("DecisionModelSection installing vs saving lock separation", () => {
	it("disables engine switch during local Laya install without locking master, point, or corpus switches", async () => {
		let resolveInstall!: (status: LocalLayaStatusView) => void;
		const readyStatus: LocalLayaStatusView = {
			installed: true,
			runtimeReady: true,
			platformSupported: true,
			modelId: "drone-laya-zh-en-v1",
			modelSource: "builtin-hf",
			modelDir: "/tmp/laya",
			diskBytes: 355 * MB,
			state: "ready-idle",
		};
		const base: DecisionModelSettings = {
			enabled: true,
			engine: "laya-local",
			points: { ...DEFAULT_DECISION_POINTS },
			apiKeySet: false,
			corpusCaptureEnabled: false,
			localLaya: {
				installed: false,
				runtimeReady: false,
				platformSupported: true,
				modelId: null,
				modelSource: null,
				modelDir: null,
				diskBytes: 0,
				state: "not-installed",
			},
		};
		piMock.getDecisionModelSettings.mockResolvedValue(base);
		piMock.installLocalLayaModel.mockImplementation(
			() =>
				new Promise<LocalLayaStatusView>((resolve) => {
					resolveInstall = resolve;
				}),
		);

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByTestId("v2-dm-expand-btn"));
		fireEvent.click(screen.getByTestId("v2-dm-local-install"));

		await waitFor(() => {
			const cloudBtn = screen.getByRole("button", { name: "云端引擎（TypeSafe Jev）" }) as HTMLButtonElement;
			expect(cloudBtn.disabled).toBe(true);
		});
		expect((screen.getByTestId("v2-dm-master-switch") as HTMLButtonElement).disabled).toBe(false);
		expect((screen.getByTestId("v2-dm-point-turnRouting") as HTMLButtonElement).disabled).toBe(false);
		expect((screen.getByTestId("v2-dm-corpus-switch") as HTMLButtonElement).disabled).toBe(false);

		resolveInstall(readyStatus);
		await waitFor(() => {
			const cloudBtn = screen.getByRole("button", { name: "云端引擎（TypeSafe Jev）" }) as HTMLButtonElement;
			expect(cloudBtn.disabled).toBe(false);
		});
	});
});
