// @vitest-environment jsdom
import { DEFAULT_DECISION_POINTS, type DecisionModelSettings, type LocalLayaStatusView } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore, useT } from "../../i18n";
import { useMobileNavStore } from "../mobile/use-mobile-layout";
import { DecisionModelSection } from "./DecisionModelSection";
import { LocalLayaFields, localLayaStatusMeta } from "./LocalLayaFields";

const { piMock, askConfirmMock } = vi.hoisted(() => ({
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
	askConfirmMock: vi.fn<(opts: unknown) => Promise<boolean>>(),
}));

vi.mock("../../api", () => ({ getPi: () => piMock }));
vi.mock("../confirm-store", () => ({ askConfirm: (opts: unknown) => askConfirmMock(opts) }));

const MB = 1024 * 1024;

function Harness({
	initialStatus,
	onTest = vi.fn(),
}: {
	initialStatus: LocalLayaStatusView;
	onTest?: () => void;
}) {
	const t = useT();
	const [settings, setSettings] = useState<DecisionModelSettings>({
		enabled: true,
		engine: "laya-local",
		points: { ...DEFAULT_DECISION_POINTS },
		apiKeySet: false,
		corpusCaptureEnabled: false,
		localLaya: initialStatus,
	});
	const [busy, setBusy] = useState(false);
	const runBusy = (task: () => Promise<void>) => {
		setBusy(true);
		void task().finally(() => setBusy(false));
	};
	return (
		<LocalLayaFields
			status={settings.localLaya}
			busy={busy}
			testing={false}
			testResult={null}
			setSettings={setSettings}
			runBusy={runBusy}
			onTest={onTest}
			t={t}
		/>
	);
}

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
	askConfirmMock.mockResolvedValue(true);
});

afterEach(() => {
	cleanup();
});

describe("LocalLayaFields not-installed & unsupported", () => {
	it("renders not-installed state with install/import buttons and info banner, and triggers install", async () => {
		const readyStatus: LocalLayaStatusView = {
			installed: true,
			runtimeReady: true,
			platformSupported: true,
			modelId: "drone-laya-zh-en-v1",
			modelSource: "builtin-hf",
			modelDir: "/Users/test/.pi/agent/drone/local-laya/models/drone-laya-zh-en-v1",
			diskBytes: 355 * MB,
			state: "ready-idle",
		};
		piMock.installLocalLayaModel.mockResolvedValue(readyStatus);

		render(
			<Harness
				initialStatus={{
					installed: false,
					runtimeReady: false,
					platformSupported: true,
					modelId: null,
					modelSource: null,
					modelDir: null,
					diskBytes: 0,
					state: "not-installed",
				}}
			/>,
		);

		expect(screen.getByTestId("v2-dm-local-status").textContent).toContain("未安装");
		expect(screen.getByTestId("v2-dm-local-banner").textContent).toContain("355 MB");
		fireEvent.click(screen.getByTestId("v2-dm-local-install"));

		await waitFor(() => {
			expect(piMock.installLocalLayaModel).toHaveBeenCalledTimes(1);
			expect(screen.getByTestId("v2-dm-local-status").textContent).toContain("已安装 · 空闲零内存");
			expect(screen.queryByTestId("v2-dm-local-banner")).toBeNull();
		});
	});

	it("disables one-click install and renders warning banner when platform is unsupported", () => {
		render(
			<Harness
				initialStatus={{
					installed: false,
					runtimeReady: false,
					platformSupported: false,
					modelId: null,
					modelSource: null,
					modelDir: null,
					diskBytes: 0,
					state: "not-installed",
				}}
			/>,
		);

		expect(screen.getByTestId("v2-dm-local-status").textContent).toContain("当前平台暂不支持");
		expect((screen.getByTestId("v2-dm-local-install") as HTMLButtonElement).disabled).toBe(true);
		expect(screen.getByTestId("v2-dm-local-banner").getAttribute("data-tone")).toBe("warn");
	});
});

describe("LocalLayaFields installing progress", () => {
	it("renders native <progress> with MB progress and cancels installation on click", async () => {
		piMock.cancelLocalLayaInstall.mockResolvedValue(undefined);
		render(
			<Harness
				initialStatus={{
					installed: false,
					runtimeReady: false,
					platformSupported: true,
					modelId: null,
					modelSource: null,
					modelDir: null,
					diskBytes: 0,
					state: "installing",
					progress: {
						stage: "downloading-model",
						downloadedBytes: 205 * MB,
						totalBytes: 331 * MB,
					},
				}}
			/>,
		);

		expect(screen.getByTestId("v2-dm-local-status").textContent).toContain("62% · 205/331 MB");
		const progressEl = screen.getByRole("progressbar") as HTMLProgressElement;
		expect(progressEl.tagName).toBe("PROGRESS");
		expect(progressEl.max).toBe(331 * MB);
		expect(progressEl.value).toBe(205 * MB);

		fireEvent.click(screen.getByTestId("v2-dm-local-cancel"));
		await waitFor(() => expect(piMock.cancelLocalLayaInstall).toHaveBeenCalledTimes(1));
	});
});

describe("LocalLayaFields installed & error states", () => {
	it("shows installed metadata, calls test/import, and requires danger confirmation before uninstall", async () => {
		const onTest = vi.fn();
		const uninstalled: LocalLayaStatusView = {
			installed: false,
			runtimeReady: false,
			platformSupported: true,
			modelId: null,
			modelSource: null,
			modelDir: null,
			diskBytes: 0,
			state: "not-installed",
		};
		piMock.uninstallLocalLayaModel.mockResolvedValue(uninstalled);

		render(
			<Harness
				onTest={onTest}
				initialStatus={{
					installed: true,
					runtimeReady: true,
					platformSupported: true,
					modelId: "laya-custom",
					modelSource: "custom-local",
					modelDir: "/Users/test/models/my-laya",
					diskBytes: 340 * MB,
					state: "running",
				}}
			/>,
		);

		expect(screen.getByTestId("v2-dm-local-status").textContent).toContain(
			"已安装 · 运行中（空闲 5 分钟自动释放）",
		);
		expect(screen.getByTestId("v2-dm-local-meta").textContent).toContain("本地自定义目录");
		expect(screen.getByTestId("v2-dm-local-meta").textContent).toContain("340 MB");
		expect(screen.getByTestId("v2-dm-local-dir").textContent).toContain("/Users/test/models/my-laya");
		expect(screen.queryByTestId("v2-dm-local-banner")).toBeNull();

		fireEvent.click(screen.getByTestId("v2-dm-local-test"));
		expect(onTest).toHaveBeenCalledTimes(1);

		askConfirmMock.mockResolvedValueOnce(false);
		fireEvent.click(screen.getByTestId("v2-dm-local-uninstall"));
		await waitFor(() => expect(askConfirmMock).toHaveBeenCalledTimes(1));
		expect(piMock.uninstallLocalLayaModel).not.toHaveBeenCalled();

		askConfirmMock.mockResolvedValueOnce(true);
		fireEvent.click(screen.getByTestId("v2-dm-local-uninstall"));
		await waitFor(() => {
			expect(piMock.uninstallLocalLayaModel).toHaveBeenCalledTimes(1);
			expect(screen.getByTestId("v2-dm-local-status").textContent).toContain("未安装");
		});
	});
});

describe("LocalLayaFields error state", () => {
	it("shows error chip and error banner when installation failed", () => {
		render(
			<Harness
				initialStatus={{
					installed: false,
					runtimeReady: false,
					platformSupported: true,
					modelId: null,
					modelSource: null,
					modelDir: null,
					diskBytes: 0,
					state: "error",
					error: "磁盘剩余空间不足 1 GB",
				}}
			/>,
		);

		expect(screen.getByTestId("v2-dm-local-status").textContent).toContain("安装失败");
		const banner = screen.getByTestId("v2-dm-local-banner");
		expect(banner.getAttribute("data-tone")).toBe("err");
		expect(banner.textContent).toContain("磁盘剩余空间不足 1 GB");

		const chip = localLayaStatusMeta(undefined, ((k: string) => k) as ReturnType<typeof useT>);
		expect(chip.tone).toBe("idle");
	});
});

describe("DecisionModelSection local Laya engine & live progress", () => {
	it("switches to local Laya engine, receives live progress events, and keeps 6 points & corpus card", async () => {
		let emitProgress: ((status: LocalLayaStatusView) => void) | undefined;
		const unsub = vi.fn();
		const base: DecisionModelSettings = {
			enabled: false,
			points: { ...DEFAULT_DECISION_POINTS },
			apiKeySet: false,
			corpusCaptureEnabled: false,
		};
		piMock.getDecisionModelSettings.mockResolvedValue(base);
		piMock.onLocalLayaProgress.mockImplementation((cb) => {
			emitProgress = cb;
			return unsub;
		});
		piMock.saveDecisionModelSettings.mockResolvedValue({ ...base, enabled: true, engine: "laya-local" });

		const { unmount } = render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByTestId("v2-dm-expand-btn"));
		const privacy = () => screen.getByTestId("v2-dm-privacy-note").textContent ?? "";
		expect(privacy()).toContain("仅发送脱敏后的短提问");
		fireEvent.click(screen.getByRole("button", { name: "本地引擎（Laya · 免费离线）" }));

		await waitFor(() => {
			expect(piMock.saveDecisionModelSettings).toHaveBeenCalledWith({ enabled: false, engine: "laya-local" });
			expect(screen.getByTestId("v2-dm-local-row")).toBeTruthy();
		});
		expect(screen.queryByTestId("v2-dm-key-row")).toBeNull();
		expect(screen.getByTestId("v2-dm-usage-points")).toBeTruthy();
		expect(screen.getByTestId("v2-dm-corpus-card")).toBeTruthy();
		expect(privacy()).toContain("决策数据零出境");
		expect(privacy()).not.toContain("仅发送脱敏后的短提问");

		emitProgress?.({
			installed: false,
			runtimeReady: false,
			platformSupported: true,
			modelId: null,
			modelSource: null,
			modelDir: null,
			diskBytes: 0,
			state: "installing",
			progress: { stage: "verifying", downloadedBytes: 331 * MB, totalBytes: 331 * MB },
		});
		await waitFor(() =>
			expect(screen.getByTestId("v2-dm-local-progress").textContent).toContain("SHA-256 校验"),
		);

		unmount();
		expect(unsub).toHaveBeenCalledTimes(1);
	});
});

describe("DecisionModelSection local Laya warmup refresh", () => {
	it("refreshes local Laya running state immediately after warmup test and reverts to idle on progress event", async () => {
		let emitProgress: ((status: LocalLayaStatusView) => void) | undefined;
		const idleStatus: LocalLayaStatusView = {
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
			localLaya: idleStatus,
		};
		piMock.getDecisionModelSettings
			.mockResolvedValueOnce(base)
			.mockResolvedValueOnce({ ...base, localLaya: { ...idleStatus, state: "running" } });
		piMock.testDecisionModelConnection.mockResolvedValue({ ok: true, enabled: true, latencyMs: 120 });
		piMock.onLocalLayaProgress.mockImplementation((cb) => {
			emitProgress = cb;
			return () => undefined;
		});

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByTestId("v2-dm-expand-btn"));
		expect(screen.getByTestId("v2-dm-local-status").textContent).toContain("已安装 · 空闲零内存");

		fireEvent.click(screen.getByTestId("v2-dm-local-test"));
		await waitFor(() =>
			expect(screen.getByTestId("v2-dm-local-status").textContent).toContain(
				"已安装 · 运行中（空闲 5 分钟自动释放）",
			),
		);
		emitProgress?.(idleStatus);
		await waitFor(() =>
			expect(screen.getByTestId("v2-dm-local-status").textContent).toContain("已安装 · 空闲零内存"),
		);
	});
});

describe("DecisionModelSection mobile read-only engine card", () => {
	it("shows engine and status on mobile without desktop-only install/uninstall actions", async () => {
		useMobileNavStore.setState({ forcedPreview: true });
		piMock.getDecisionModelSettings.mockResolvedValue({
			enabled: true,
			engine: "laya-local",
			points: { ...DEFAULT_DECISION_POINTS },
			apiKeySet: false,
			corpusCaptureEnabled: false,
			localLaya: {
				installed: true,
				runtimeReady: true,
				platformSupported: true,
				modelId: "drone-laya-zh-en-v1",
				modelSource: "builtin-hf",
				modelDir: "/tmp/laya",
				diskBytes: 355 * MB,
				state: "ready-idle",
			},
		});

		render(<DecisionModelSection />);
		await waitFor(() => expect(piMock.getDecisionModelSettings).toHaveBeenCalledTimes(1));
		expect(screen.queryByTestId("v2-dm-master-switch")).toBeNull();
		fireEvent.click(screen.getByTestId("v2-dm-expand-btn"));

		const card = screen.getByTestId("v2-mobile-decision-engine-card");
		expect(card.textContent).toContain("本地 Laya ONNX（离线）");
		expect(card.textContent).toContain("6/6 项科研决策点已开启");
		expect(screen.queryByTestId("v2-dm-local-install")).toBeNull();
		expect(screen.queryByTestId("v2-dm-local-uninstall")).toBeNull();
		expect(screen.queryByTestId("v2-dm-local-import")).toBeNull();
	});
});
