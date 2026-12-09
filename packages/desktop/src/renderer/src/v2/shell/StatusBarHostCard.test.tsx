// @vitest-environment jsdom
import type { ComputeHost, ProviderInfo, ProviderTestResult } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLanguage, useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useProjectSpaceStore } from "../projects/use-project-meta";
import { StatusBarHostCard } from "./StatusBarHostCard";
import { extractBaseUrlHostPort, isPrivateOrHostProvider } from "./use-statusbar-hosts";

const listHostsMock = vi.fn<() => Promise<ComputeHost[]>>();
const probeHostMock = vi.fn<(id: string) => Promise<ComputeHost>>();
const listProvidersMock = vi.fn<() => Promise<ProviderInfo[]>>();
const testProviderMock = vi.fn<(id: string) => Promise<ProviderTestResult>>();
const isMobileMock = vi.fn(() => false);

vi.mock("../../api", () => ({
	getPi: () => ({
		listHosts: listHostsMock,
		probeHost: probeHostMock,
		listProviders: listProvidersMock,
		testProvider: testProviderMock,
		getProjectMeta: vi.fn(async () => ({})),
		getPermissionConfig: vi.fn(async () => ({ enabled: true })),
		getModelPrefs: vi.fn(async () => ({ hiddenModels: {}, subagentModels: {}, subagentThinking: {} })),
		listSubagents: vi.fn(async () => []),
		listSlashCommandsForCwd: vi.fn(async () => []),
	}),
}));

vi.mock("../mobile/use-mobile-layout", () => ({
	useIsMobileLayout: () => isMobileMock(),
}));

const BASE_HOST_META = {
	authState: "ready" as const,
	managed: true,
	createdAt: "2026-12-01T00:00:00Z",
	updatedAt: "2026-12-09T10:00:00Z",
};

const REMOTE_HOST_OK: ComputeHost = {
	...BASE_HOST_META,
	id: "host-dell",
	alias: "dell",
	displayName: "Dell GPU",
	kind: "ssh",
	endpoint: "10.126.126.5",
	port: 22,
	user: "bio",
	capabilities: [],
	resources: { cpuCores: 32, memoryBytes: 64 * 1024 ** 3, gpuCount: 2 },
	health: { status: "healthy", checkedAt: "2026-12-09T10:00:00Z" },
};

const REMOTE_HOST_OFFLINE: ComputeHost = {
	...BASE_HOST_META,
	id: "host-hpc",
	alias: "hpc-node",
	displayName: "HPC Node",
	kind: "scheduler",
	endpoint: "192.168.10.8",
	port: 2222,
	user: "lab",
	capabilities: [],
	health: {
		status: "offline",
		checkedAt: "2026-12-09T10:00:00Z",
		details: "connect ECONNREFUSED 192.168.10.8:2222",
	},
};

const LOCAL_HOST: ComputeHost = {
	...BASE_HOST_META,
	id: "local",
	alias: "local",
	displayName: "Local",
	kind: "local",
	capabilities: [],
	health: { status: "healthy" },
};

const PRIVATE_MODEL_PROVIDER: ProviderInfo = {
	id: "strata",
	name: "Strata LAN",
	custom: true,
	configured: true,
	baseUrl: "http://secret:token@10.126.126.5:8080/v1?key=abc",
	models: [
		{ id: "qwen-72b", name: "Qwen 72B" },
		{ id: "deepseek-r1", name: "DeepSeek R1" },
	],
};

const PUBLIC_CLOUD_PROVIDER: ProviderInfo = {
	id: "openai",
	name: "OpenAI",
	custom: false,
	configured: true,
	baseUrl: "https://api.openai.com/v1",
	models: [{ id: "gpt-5", name: "GPT-5" }],
};

beforeEach(async () => {
	await loadLanguage("zh");
	await loadLanguage("en");
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: "/Users/test/research/alpha" });
	useProjectSpaceStore.setState({
		meta: { "/Users/test/research/alpha": { defaultHost: "host-dell" } },
		pending: {},
	});
	useUiStore.setState({ view: "chat" });
	useSettingsStore.setState({ open: false, category: "general" });
	isMobileMock.mockReset().mockReturnValue(false);
	listHostsMock.mockReset().mockResolvedValue([]);
	probeHostMock.mockReset();
	listProvidersMock.mockReset().mockResolvedValue([]);
	testProviderMock.mockReset();
});

afterEach(() => {
	cleanup();
});

describe("use-statusbar-hosts helpers", () => {
	it("extracts sanitized host:port without credentials or query params", () => {
		expect(extractBaseUrlHostPort("http://user:pass@10.126.126.5:8080/v1?api_key=xyz")).toBe(
			"10.126.126.5:8080",
		);
		expect(extractBaseUrlHostPort("http://localhost:11434/api")).toBe("localhost:11434");
		expect(extractBaseUrlHostPort("not-a-url")).toBe("");
		expect(extractBaseUrlHostPort(undefined)).toBe("");
	});

	it("identifies private/local/custom configured providers and excludes public builtin providers", () => {
		expect(isPrivateOrHostProvider(PRIVATE_MODEL_PROVIDER)).toBe(true);
		expect(isPrivateOrHostProvider(PUBLIC_CLOUD_PROVIDER)).toBe(false);
		expect(
			isPrivateOrHostProvider({
				...PUBLIC_CLOUD_PROVIDER,
				id: "ollama",
				baseUrl: "http://127.0.0.1:11434/v1",
			}),
		).toBe(true);
		expect(isPrivateOrHostProvider({ ...PRIVATE_MODEL_PROVIDER, configured: false })).toBe(false);
	});
});

describe("StatusBarHostCard", () => {
	it("stays hidden when no remote compute hosts or private/custom model providers exist", async () => {
		listHostsMock.mockResolvedValue([LOCAL_HOST]);
		listProvidersMock.mockResolvedValue([PUBLIC_CLOUD_PROVIDER]);

		const { container } = render(<StatusBarHostCard initialDelayMs={0} />);
		await waitFor(() => {
			expect(listHostsMock).toHaveBeenCalledTimes(1);
			expect(listProvidersMock).toHaveBeenCalledTimes(1);
		});
		expect(container.firstChild).toBeNull();
		expect(screen.queryByTestId("statusbar-hosts-trigger")).toBeNull();
	});

	it("renders online summary dot & count when all compute hosts are healthy", async () => {
		listHostsMock.mockResolvedValue([
			REMOTE_HOST_OK,
			{ ...REMOTE_HOST_OFFLINE, health: { status: "healthy" } },
		]);
		listProvidersMock.mockResolvedValue([]);

		render(<StatusBarHostCard initialDelayMs={0} />);
		const trigger = await screen.findByTestId("statusbar-hosts-trigger");
		expect(trigger.textContent).toContain("主机 · 2/2 在线");
		expect(trigger.querySelector(".v2-sb-dot")?.getAttribute("data-tone")).toBe("ok");
	});

	it("does not render or fetch on mobile layout", () => {
		isMobileMock.mockReturnValue(true);
		const { container } = render(<StatusBarHostCard initialDelayMs={0} />);
		expect(container.firstChild).toBeNull();
		expect(listHostsMock).not.toHaveBeenCalled();
		expect(listProvidersMock).not.toHaveBeenCalled();
	});
});

describe("StatusBarHostCard interactions", () => {
	it("shows offline status, expands popover with both groups, probes single host and tests model failure", async () => {
		listHostsMock.mockResolvedValue([LOCAL_HOST, REMOTE_HOST_OK, REMOTE_HOST_OFFLINE]);
		listProvidersMock.mockResolvedValue([PUBLIC_CLOUD_PROVIDER, PRIVATE_MODEL_PROVIDER]);
		probeHostMock.mockResolvedValue({
			...REMOTE_HOST_OFFLINE,
			health: { status: "healthy", checkedAt: "2026-12-09T10:05:00Z" },
		});
		testProviderMock.mockResolvedValueOnce({
			ok: false,
			error:
				"Connect Timeout Error (attempted address: http://alice.smith:12345secret@10.126.126.5:8080/v1?api_key=sk-leak, elapsed 10s)",
		});

		render(<StatusBarHostCard initialDelayMs={0} />);
		const trigger = await screen.findByTestId("statusbar-hosts-trigger");
		expect(trigger.textContent).toContain("主机 · 1 离线");
		expect(trigger.querySelector(".v2-sb-dot")?.getAttribute("data-tone")).toBe("err");

		fireEvent.click(trigger);
		const popover = screen.getByTestId("statusbar-hosts-popover");
		expect(popover.getAttribute("data-popover-open")).toBe("true");
		expect(popover.textContent).toContain("算力主机");
		expect(popover.textContent).toContain("Dell GPU");
		expect(popover.textContent).toContain("默认");
		expect(popover.textContent).toContain("bio@10.126.126.5:22");
		expect(popover.textContent).toContain("主机 / 自定义模型服务");
		expect(popover.textContent).toContain("Strata LAN");
		expect(popover.textContent).toContain("10.126.126.5:8080");
		expect(popover.textContent).not.toContain("secret:token");
		expect(popover.textContent).toContain("2 个模型");

		fireEvent.click(screen.getByTestId("statusbar-host-probe-host-hpc"));
		await waitFor(() => {
			expect(probeHostMock).toHaveBeenCalledWith("host-hpc");
			expect(screen.getByTestId("statusbar-host-compute-host-hpc").textContent).toContain("在线");
		});

		fireEvent.click(screen.getByTestId("statusbar-host-test-strata"));
		await waitFor(() => {
			expect(testProviderMock).toHaveBeenCalledWith("strata");
			expect(screen.getByTestId("statusbar-host-model-strata").textContent).toContain("连接失败");
		});
		const strataRow = screen.getByTestId("statusbar-host-model-strata");
		expect(strataRow.textContent).toContain("连接模型主机 10.126.126.5:8080 超时");
		expect(strataRow.innerHTML).not.toContain("12345secret");
		expect(strataRow.innerHTML).not.toContain("sk-leak");
	});

	it("probes all hosts and navigates to hosts view and model settings", async () => {
		listHostsMock.mockResolvedValue([REMOTE_HOST_OK]);
		listProvidersMock.mockResolvedValue([PRIVATE_MODEL_PROVIDER]);
		probeHostMock.mockResolvedValue(REMOTE_HOST_OK);
		testProviderMock.mockResolvedValue({ ok: true });

		render(<StatusBarHostCard initialDelayMs={0} />);
		const trigger = await screen.findByTestId("statusbar-hosts-trigger");
		fireEvent.click(trigger);

		fireEvent.click(screen.getByTestId("statusbar-hosts-probe-all"));
		await waitFor(() => {
			expect(probeHostMock).toHaveBeenCalledWith("host-dell");
			expect(testProviderMock).toHaveBeenCalledWith("strata");
			expect(screen.getByTestId("statusbar-host-model-strata").textContent).toContain("已连接");
		});
		expect(trigger.textContent).toContain("主机 · 2/2 在线");

		fireEvent.click(screen.getByTestId("statusbar-hosts-manage"));
		expect(useUiStore.getState().view).toBe("hosts");

		fireEvent.click(trigger);
		fireEvent.click(screen.getByTestId("statusbar-hosts-models"));
		expect(useSettingsStore.getState().open).toBe(true);
		expect(useSettingsStore.getState().category).toBe("models");
	});
});
