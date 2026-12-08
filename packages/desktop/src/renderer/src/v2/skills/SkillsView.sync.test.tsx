// @vitest-environment jsdom
import type {
	ConfiguredPackageInfo,
	McpConfigServer,
	McpConfigSnapshot,
	McpStatus,
	McpStatusEvent,
} from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLanguage, useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useCatalogStore } from "../../stores/catalog";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useBriefStore } from "./brief-store";
import { SkillsView } from "./SkillsView";

interface MockState {
	mcpServers: McpConfigServer[];
	mcpStatus: McpStatus;
	configured: ConfiguredPackageInfo[];
	mcpListeners: Set<(event: McpStatusEvent) => void>;
}

const BIOMCP_SERVER: McpConfigServer = {
	name: "biomcp",
	transport: "stdio",
	command: "uvx",
	disabled: false,
	scope: "user",
	sourcePath: "/tmp/.pi/agent/mcp.json",
};

function makeStatus(servers: McpStatus["servers"]): McpStatus {
	return {
		version: 1,
		servers,
		totalTools: servers.reduce((acc, s) => acc + s.toolCount, 0),
		totalResources: 0,
		connectedCount: servers.filter((s) => s.status === "connected").length,
		disabledCount: servers.filter((s) => s.disabled).length,
	};
}

function createEmptyState(): MockState {
	return { mcpServers: [], mcpStatus: makeStatus([]), configured: [], mcpListeners: new Set() };
}

function createStaticStubs() {
	return {
		listSkillRepositories: vi.fn(async () => []),
		getZoteroStatus: vi.fn(async () => null),
		getInstitutionalStatus: vi.fn(async () => null),
		listPluginSources: vi.fn(async () => []),
		getKnowledgeVaultConfig: vi.fn(async () => null),
		listResearchSkillSources: vi.fn(async () => []),
		getResearchSkillsStatus: vi.fn(async () => ({ installed: false, sources: [] })),
		getResourceBriefs: vi.fn(async () => ({})),
		generateResourceBriefs: vi.fn(async () => ({ status: "unavailable" as const, results: [] })),
		listBots: vi.fn(async () => []),
		listSkills: vi.fn(async () => []),
		listSlashCommandsForCwd: vi.fn(async () => []),
		listSettings: vi.fn(async () => ({})),
		getSettings: vi.fn(async () => ({})),
		listProviders: vi.fn(async () => []),
		getPermissionConfig: vi.fn(async () => ({ enabled: true })),
		getModelPrefs: vi.fn(async () => ({})),
		listSubagents: vi.fn(async () => []),
		listModels: vi.fn(async () => []),
		getActiveModel: vi.fn(async () => null),
		searchCatalog: vi.fn(async () => ({ packages: [], page: 1, total: 0 })),
	};
}

function createMockPi(state: MockState) {
	const getMcpConfig = vi.fn(
		async (): Promise<McpConfigSnapshot> => ({
			path: "/tmp/.pi/agent/mcp.json",
			cwd: null,
			servers: state.mcpServers,
		}),
	);
	const addMcpPreset = vi.fn(async () => {
		state.mcpServers = [BIOMCP_SERVER];
		state.mcpStatus = makeStatus([{ name: "biomcp", status: "connected", toolCount: 7, disabled: false }]);
		return { added: true, path: "/tmp/.pi/agent/mcp.json" };
	});
	const installPackage = vi.fn(async (name: string, version: string) => {
		state.configured = [...state.configured, { source: `npm:${name}@${version}`, scope: "user" }];
		return {
			operation: "install" as const,
			status: "applied" as const,
			effect: "current-session" as const,
			source: `npm:${name}@${version}`,
			events: [{ type: "installed" as const, at: Date.now() }],
			packageName: name,
			version,
			scope: "user" as const,
		};
	});
	const pi = {
		...createStaticStubs(),
		getMcpConfig,
		getMcpStatus: vi.fn(async (): Promise<McpStatus> => state.mcpStatus),
		addMcpPreset,
		listConfiguredPackages: vi.fn(async (): Promise<ConfiguredPackageInfo[]> => state.configured),
		installPackage,
		onMcpEvent: vi.fn((cb: (event: McpStatusEvent) => void) => {
			state.mcpListeners.add(cb);
			return () => {
				state.mcpListeners.delete(cb);
			};
		}),
	};
	return { pi, getMcpConfig, addMcpPreset };
}

function resetStores() {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null, activeSessionId: null });
	useSettingsStore.setState({ skills: [] });
	useBotsStore.setState({ rows: [] });
	useBriefStore.setState({ briefs: {}, progress: null });
	useCatalogStore.setState({
		catalogType: "",
		catalogPackages: [],
		catalogPage: 0,
		catalogLoading: false,
		installErrors: {},
		removeErrors: {},
		configuredPackages: [],
	});
}

beforeEach(async () => {
	await loadLanguage("zh");
	resetStores();
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

async function testRecommendedMcpSync() {
	const state = createEmptyState();
	const { pi, addMcpPreset } = createMockPi(state);
	vi.stubGlobal("pi", pi);

	render(<SkillsView />);
	fireEvent.click(screen.getByRole("tab", { name: /推荐目录/ }));
	const biomcpTitle = await screen.findByText(/BioMCP（生物医学变异与临床检索）/);
	const installBtn = biomcpTitle.closest(".v2-cap-item")?.querySelector("button");
	expect(installBtn).not.toBeNull();
	if (installBtn) fireEvent.click(installBtn);

	await waitFor(() => expect(addMcpPreset).toHaveBeenCalledWith("biomcp"));
	fireEvent.click(screen.getByRole("tab", { name: /已安装/ }));
	fireEvent.click(screen.getByRole("radio", { name: /^MCP/ }));

	const installedCard = await screen.findByTestId("v2-cap-mcp:biomcp");
	expect(installedCard.textContent).toContain("biomcp");
	expect(installedCard.textContent).toContain("BioMCP（生物医学变异与临床检索）");
	expect(installedCard.textContent).toContain("7 个工具");

	fireEvent.change(screen.getByRole("searchbox"), { target: { value: "生物医学" } });
	expect(screen.getByTestId("v2-cap-mcp:biomcp")).toBeTruthy();
}

async function testDraftNullCwdMcpEvent() {
	const state = createEmptyState();
	const { pi, getMcpConfig } = createMockPi(state);
	vi.stubGlobal("pi", pi);

	render(<SkillsView />);
	await waitFor(() => expect(getMcpConfig).toHaveBeenCalledTimes(1));

	state.mcpServers = [BIOMCP_SERVER];
	const event: McpStatusEvent = {
		cwd: "/Users/test/workspace",
		status: makeStatus([{ name: "biomcp", status: "connected", toolCount: 5, disabled: false }]),
	};
	act(() => {
		for (const listener of state.mcpListeners) listener(event);
	});

	await waitFor(() => expect(getMcpConfig).toHaveBeenCalledTimes(2));
	fireEvent.click(screen.getByRole("radio", { name: /^MCP/ }));
	const installedCard = await screen.findByTestId("v2-cap-mcp:biomcp");
	expect(installedCard.textContent).toContain("BioMCP（生物医学变异与临床检索）");
	expect(installedCard.textContent).toContain("5 个工具");
}

async function testCatalogPluginVisibility() {
	const state = createEmptyState();
	const { pi } = createMockPi(state);
	vi.stubGlobal("pi", pi);

	render(<SkillsView />);
	await act(async () => {
		await useCatalogStore.getState().installCatalogPackage("pi-lab-notes", "2.3.0");
	});

	fireEvent.click(screen.getByRole("radio", { name: /^插件/ }));
	const pluginCard = await screen.findByTestId("v2-cap-plugin:user:npm:pi-lab-notes@2.3.0");
	expect(pluginCard.textContent).toContain("pi-lab-notes");
}

const PUBMED_SERVER: McpConfigServer = {
	name: "pubmed",
	transport: "stdio",
	command: "uvx",
	disabled: false,
	scope: "user",
	sourcePath: "/tmp/.pi/agent/mcp.json",
};

async function testQueuedMcpSyncAndUnmountCleanup() {
	const state = createEmptyState();
	const { pi } = createMockPi(state);
	let releaseFirst!: () => void;
	let configCalls = 0;
	pi.getMcpConfig = vi.fn(async (): Promise<McpConfigSnapshot> => {
		configCalls += 1;
		if (configCalls === 2) {
			await new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
		}
		return { path: "/tmp/.pi/agent/mcp.json", cwd: null, servers: [...state.mcpServers] };
	});
	vi.stubGlobal("pi", pi);

	const view = render(<SkillsView />);
	await waitFor(() => expect(pi.getMcpConfig).toHaveBeenCalledTimes(1));

	state.mcpServers = [BIOMCP_SERVER];
	act(() => {
		for (const listener of state.mcpListeners)
			listener({
				cwd: "/work/a",
				status: makeStatus([{ name: "biomcp", status: "connected", toolCount: 2, disabled: false }]),
			});
	});
	await waitFor(() => expect(pi.getMcpConfig).toHaveBeenCalledTimes(2));

	// Second MCP arrives while first refresh is still in flight -> must queue a follow-up refresh
	state.mcpServers = [BIOMCP_SERVER, PUBMED_SERVER];
	act(() => {
		for (const listener of state.mcpListeners)
			listener({
				cwd: "/work/a",
				status: makeStatus([
					{ name: "biomcp", status: "connected", toolCount: 2, disabled: false },
					{ name: "pubmed", status: "connected", toolCount: 4, disabled: false },
				]),
			});
	});
	releaseFirst();

	await waitFor(() => expect(pi.getMcpConfig).toHaveBeenCalledTimes(3));
	fireEvent.click(screen.getByRole("radio", { name: /^MCP/ }));
	expect(await screen.findByTestId("v2-cap-mcp:pubmed")).toBeTruthy();

	view.unmount();
	expect(state.mcpListeners.size).toBe(0);
}

describe("SkillsView recommended sync and MCP preset visibility", () => {
	it(
		"shows biomcp with Chinese preset label and tool count immediately after installing from Recommended",
		testRecommendedMcpSync,
	);
	it(
		"auto-refreshes mcpConfig when draft cwd is null and onMcpEvent reports a new server",
		testDraftNullCwdMcpEvent,
	);
	it(
		"shows newly installed catalog extension immediately under Installed -> Plugin",
		testCatalogPluginVisibility,
	);
	it(
		"queues follow-up mcpConfig sync during rapid back-to-back installs and cleans up listeners on unmount",
		testQueuedMcpSyncAndUnmountCleanup,
	);
});
