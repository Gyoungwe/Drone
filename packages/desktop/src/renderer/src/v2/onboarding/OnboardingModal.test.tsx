// @vitest-environment jsdom
import type {
	ComputeHost,
	HostEnvironment,
	KnowledgeVaultConfig,
	ProviderInfo,
	ProviderTestResult,
} from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DroneSplashOverlayProps } from "../../components/shell/DroneSplashOverlay";
import { SplashHost } from "../../components/shell/SplashHost";
import { useI18nStore } from "../../i18n";
import { setSplashActive } from "../../splash";
import { useProjectsStore } from "../../stores/projects";
import { useSettingsStore } from "../../stores/settings";
import { OnboardingModal } from "./OnboardingModal";
import { ONBOARDING_DONE_KEY, ONBOARDING_VERSION, useOnboardingStore } from "./onboarding-model";

vi.mock("../../components/shell/DroneSplashOverlay", () => ({
	DroneSplashOverlay: ({ skip, onComplete }: DroneSplashOverlayProps) => {
		useEffect(() => {
			if (skip) onComplete?.();
		}, [skip, onComplete]);
		return <section data-testid="drone-splash" />;
	},
}));

const PROVIDERS: ProviderInfo[] = [
	{
		id: "anthropic",
		name: "Anthropic",
		custom: false,
		configured: true,
		oauth: { isSubscription: true },
		models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }],
	},
	{
		id: "openai",
		name: "OpenAI",
		custom: false,
		configured: false,
		models: [{ id: "gpt-4o", name: "GPT-4o" }],
	},
];

const HOST_ENV: HostEnvironment = {
	os: "macOS 15",
	kernel: "24.0.0",
	arch: "arm64",
	hostname: "lab-mac",
	cpu: { model: "Apple M3", cores: 12, loadPercent: 18 },
	memory: { totalBytes: 32 * 1024 ** 3, freeBytes: 18 * 1024 ** 3 },
	disk: null,
	tools: [
		{ id: "python3", label: "Python", version: "3.11.9" },
		{ id: "r", label: "R", version: null },
		{ id: "git", label: "Git", version: "2.45.0" },
	],
	pythonPackages: 42,
	npmPackages: 10,
	probedAt: "2026-12-05T00:00:00Z",
};

const REMOTE_HOSTS: ComputeHost[] = [
	{
		id: "hpc-1",
		alias: "hpc-login",
		displayName: "HPC Login",
		kind: "ssh",
		authState: "ready",
		managed: true,
		health: { status: "healthy" },
		capabilities: [],
		createdAt: "2026-12-05T00:00:00Z",
		updatedAt: "2026-12-05T00:00:00Z",
	},
];

function createPiMock() {
	return {
		listProviders: vi.fn(async () => PROVIDERS),
		testProvider: vi.fn(async (): Promise<ProviderTestResult> => ({ ok: true, modelId: "claude-sonnet-4" })),
		getSearchModel: vi.fn(async () => null),
		setSearchModel: vi.fn(async (ref: string | null) => ref),
		hostEnvironment: vi.fn(async () => HOST_ENV),
		listHosts: vi.fn(async () => REMOTE_HOSTS),
		listSshConfig: vi.fn(async () => [{ alias: "hpc-login" }, { alias: "gpu-node" }]),
		listProjects: vi.fn(async () => ({ projects: [], legacyImported: true })),
		listAllSessions: vi.fn(async () => []),
		getDailyDir: vi.fn(async () => "/Users/test/.drone/daily"),
		addProject: vi.fn(async (cwd: string) => ({ root: cwd, projects: [cwd], legacyImported: true })),
		ensureProjectTrust: vi.fn(async () => true),
		getKnowledgeVaultConfig: vi.fn(
			async (): Promise<KnowledgeVaultConfig> => ({
				vault: null,
				enabled: false,
				contactEmail: null,
				suggestedEmail: "researcher@lab.edu",
			}),
		),
		saveKnowledgeVaultConfig: vi.fn(async (cfg: KnowledgeVaultConfig) => cfg),
		formalKnowledgeVault: vi.fn(async () => "/Users/test/FormalVault"),
		pickDirectory: vi.fn(async () => "/Users/test/PickedDir"),
		getPermissionConfig: vi.fn(async () => ({ enabled: true })),
		getContextManagerConfig: vi.fn(async () => ({ mode: "evaporation" })),
		getChannelWatchConfig: vi.fn(async () => ({ enabled: false })),
		listSubagents: vi.fn(async () => []),
		listSkills: vi.fn(async () => []),
	};
}

const testState = { pi: createPiMock() };

function resetEnv() {
	localStorage.clear();
	sessionStorage.clear();
	setSplashActive(false);
	useI18nStore.setState({ language: "zh" });
	useOnboardingStore.setState({ open: false });
	useSettingsStore.setState({ open: false, category: "models" });
	useProjectsStore.setState({ addedProjects: [], selectedCwd: null, allSessions: [], loaded: false });
	testState.pi = createPiMock();
	vi.stubGlobal("pi", testState.pi);
	HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
		this.setAttribute("open", "");
	});
	HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
		this.removeAttribute("open");
		this.dispatchEvent(new Event("close"));
	});
}

describe("OnboardingModal step 1 & splash sequencing", () => {
	beforeEach(resetEnv);
	afterEach(() => {
		cleanup();
		vi.clearAllMocks();
	});

	it("auto-opens on first launch and stays closed once completed", async () => {
		render(<OnboardingModal />);
		await waitFor(() => expect(useOnboardingStore.getState().open).toBe(true));
		expect(screen.getByTestId("v2-onboarding-dialog").hasAttribute("open")).toBe(true);

		fireEvent.click(screen.getByRole("button", { name: /稍后设置/ }));
		expect(localStorage.getItem(ONBOARDING_DONE_KEY)).toBe(ONBOARDING_VERSION);
		expect(useOnboardingStore.getState().open).toBe(false);

		cleanup();
		render(<OnboardingModal />);
		expect(useOnboardingStore.getState().open).toBe(false);
	});

	it("waits until SplashHost finishes before auto-opening on first launch", async () => {
		render(
			<>
				<OnboardingModal />
				<SplashHost version="0.35.0" />
			</>,
		);
		expect(screen.getByTestId("drone-splash")).toBeTruthy();
		expect(useOnboardingStore.getState().open).toBe(false);

		fireEvent.click(screen.getByTestId("drone-splash"));
		await waitFor(() => expect(screen.queryByTestId("drone-splash")).toBeNull());
		await waitFor(() => expect(useOnboardingStore.getState().open).toBe(true));
	});

	it("tests configured provider connectivity, highlights 401 expiry, and uses dropdown for unconfigured", async () => {
		testState.pi.testProvider.mockResolvedValueOnce({
			ok: false,
			error: "HTTP 401 Unauthorized: token expired",
		});
		render(<OnboardingModal />);
		await screen.findByTestId("v2-ob-configured-providers");

		const select = screen.getByLabelText("选择要配置的提供方") as HTMLSelectElement;
		expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
			"选择其他提供方进行配置…",
			"OpenAI",
		]);
		const configureBtn = screen.getByRole("button", { name: "去配置" }) as HTMLButtonElement;
		expect(configureBtn.disabled).toBe(true);

		fireEvent.click(screen.getByRole("button", { name: "实测连接" }));
		await waitFor(() => expect(testState.pi.testProvider).toHaveBeenCalledWith("anthropic"));
		expect((await screen.findByRole("alert")).textContent).toContain("401");

		fireEvent.change(select, { target: { value: "openai" } });
		expect(configureBtn.disabled).toBe(false);
		fireEvent.click(configureBtn);
		expect(useOnboardingStore.getState().open).toBe(false);
		expect(useSettingsStore.getState().open).toBe(true);
		expect(useSettingsStore.getState().category).toBe("models");
	});

	it("disables Next and shows probing hint while initial environment detection is in progress, keeping Skip enabled", () => {
		testState.pi.listProviders.mockImplementationOnce(() => new Promise(() => undefined));
		render(<OnboardingModal />);
		expect(screen.getByTestId("v2-ob-probing-hint")).toBeTruthy();
		expect((screen.getByRole("button", { name: "下一步" }) as HTMLButtonElement).disabled).toBe(true);
		expect((screen.getByRole("button", { name: "稍后设置 / 跳过" }) as HTMLButtonElement).disabled).toBe(
			false,
		);
	});
});

describe("OnboardingModal steps 2 & 3 flows", () => {
	beforeEach(resetEnv);
	afterEach(() => {
		cleanup();
		vi.clearAllMocks();
	});

	it("shows local toolchain & SSH hosts in Step 2, sets fallback searchModel, and saves daily + disabled vault", async () => {
		render(<OnboardingModal />);
		await screen.findByTestId("v2-ob-configured-providers");

		fireEvent.click(screen.getByRole("button", { name: "下一步" }));
		const envBox = screen.getByTestId("v2-ob-env-box");
		expect(envBox.textContent).toContain("Python");
		expect(envBox.textContent).toContain("3.11.9");
		expect(envBox.textContent).toContain("未安装");
		expect(envBox.textContent).toContain("Git");
		expect(screen.getByTestId("v2-ob-env-ssh").textContent).toContain("2");

		fireEvent.click(screen.getByRole("button", { name: "下一步" }));
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "完成初始化" }));
		});

		await waitFor(() => {
			expect(testState.pi.setSearchModel).toHaveBeenCalledWith("anthropic/claude-sonnet-4");
			expect(testState.pi.saveKnowledgeVaultConfig).toHaveBeenCalledWith({
				vault: null,
				enabled: false,
				contactEmail: null,
			});
		});
		expect(testState.pi.addProject).not.toHaveBeenCalled();
		expect(testState.pi.ensureProjectTrust).not.toHaveBeenCalled();
		expect(useOnboardingStore.getState().open).toBe(false);
	});

	it("adds selected project folder with post-close trust, validates email, and fills suggested email", async () => {
		testState.pi.pickDirectory
			.mockResolvedValueOnce("/Users/test/Projects/cortex-study")
			.mockResolvedValueOnce("/Users/test/PickedVault");
		render(<OnboardingModal />);
		await screen.findByTestId("v2-ob-configured-providers");

		fireEvent.click(screen.getByRole("button", { name: "下一步" }));
		fireEvent.click(screen.getByRole("button", { name: "选择课题目录…" }));
		await waitFor(() =>
			expect(screen.getByTestId("v2-ob-workspace-path").textContent).toContain("cortex-study"),
		);

		fireEvent.click(screen.getByRole("button", { name: "下一步" }));
		fireEvent.click(screen.getByRole("button", { name: "选择目录…" }));
		await waitFor(() => expect(screen.getByTestId("v2-ob-vault-path").textContent).toContain("PickedVault"));

		const emailInput = screen.getByLabelText(/学术开放获取联系邮箱/) as HTMLInputElement;
		fireEvent.change(emailInput, { target: { value: "bad-email" } });
		fireEvent.click(screen.getByRole("button", { name: "完成初始化" }));
		expect((await screen.findByRole("alert")).textContent).toContain("邮箱");
		expect(useOnboardingStore.getState().open).toBe(true);

		fireEvent.change(emailInput, { target: { value: "" } });
		fireEvent.click(screen.getByTestId("v2-ob-fill-email"));
		expect(emailInput.value).toBe("researcher@lab.edu");

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "完成初始化" }));
		});
		await waitFor(() => {
			expect(testState.pi.addProject).toHaveBeenCalledWith("/Users/test/Projects/cortex-study");
			expect(testState.pi.ensureProjectTrust).toHaveBeenCalledWith("/Users/test/Projects/cortex-study");
			expect(testState.pi.saveKnowledgeVaultConfig).toHaveBeenCalledWith({
				vault: "/Users/test/PickedVault",
				enabled: true,
				contactEmail: "researcher@lab.edu",
			});
		});
		expect(useOnboardingStore.getState().open).toBe(false);
	});
});
