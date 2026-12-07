// @vitest-environment jsdom
import type { LoadedSkill, McpConfigSnapshot, McpStatus } from "@drone/shared";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bot, botsBridge } from "../../components/bots/fixtures/bot-fixtures";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useCatalogStore } from "../../stores/catalog";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useBriefStore } from "./brief-store";
import { SkillsView } from "./SkillsView";

vi.mock("../../lib/install-update-app", () => ({
	restartForResearchSkillsWithGuard: vi.fn(async () => true),
}));

const skill = (name: string): LoadedSkill => ({
	name,
	description: `${name} 的说明`,
	scope: "user",
	source: "local",
	path: `/skills/${name}/SKILL.md`,
	disableModelInvocation: false,
});

const emptyMcpConfig: McpConfigSnapshot = { path: "/home/u/.pi/agent/mcp.json", cwd: null, servers: [] };
const emptyMcpStatus: McpStatus = {
	version: 1,
	servers: [],
	totalTools: 0,
	totalResources: 0,
	connectedCount: 0,
	disabledCount: 0,
};

function setup() {
	const bridge = botsBridge([bot("main", { name: "蜜蜂", main: true, avatar: "bee" })]);
	vi.stubGlobal("pi", {
		...bridge,
		listSkillRepositories: vi.fn(async () => []),
		getMcpConfig: vi.fn(async () => emptyMcpConfig),
		getMcpStatus: vi.fn(async () => emptyMcpStatus),
		getZoteroStatus: vi.fn(async () => ({ command: null, localApiReachable: true })),
		getInstitutionalStatus: vi.fn(async () => ({ config: { configured: false } })),
		onMcpEvent: vi.fn(() => () => undefined),
		getResourceBriefs: vi.fn(async () => ({})),
		generateResourceBriefs: vi.fn(async () => ({ status: "unavailable" as const })),
		listPluginSources: vi.fn(async () => []),
	});
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null });
	useSettingsStore.setState({
		skills: [skill("scanpy"), skill("astropy"), skill("qiskit")],
		refresh: async () => undefined,
	});
	useCatalogStore.setState({ configuredPackages: [], refreshConfiguredPackages: async () => undefined });
	useBotsStore.setState(useBotsStore.getInitialState());
	useBriefStore.setState({ briefs: {}, progress: null });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("V2 skills — T811ad bio MCP presets and non-bio default collapse", () => {
	it("collapses non-bio discipline skills in native <details> by default and lists 6 bio MCP presets first", async () => {
		setup();
		render(<SkillsView />);
		await screen.findByTestId("v2-cap-skill:scanpy");
		const details = screen.getByTestId("v2-nonbio-skills-details") as HTMLDetailsElement;
		expect(details.open).toBe(false);
		expect(within(details).getByText("其他非生信学科技能（2）")).toBeTruthy();
		expect(within(details).getByTestId("v2-cap-skill:astropy")).toBeTruthy();
		expect(within(details).getByTestId("v2-cap-skill:qiskit")).toBeTruthy();

		fireEvent.change(screen.getByLabelText("搜索技能、连接、MCP 或插件…"), { target: { value: "astropy" } });
		expect((screen.getByTestId("v2-nonbio-skills-details") as HTMLDetailsElement).open).toBe(true);

		fireEvent.change(screen.getByLabelText("搜索技能、连接、MCP 或插件…"), { target: { value: "" } });
		expect(screen.getByRole("tablist", { name: "技能与连接" })).toBeTruthy();
		expect(screen.getByRole("radiogroup", { name: "能力分类" })).toBeTruthy();
		fireEvent.click(screen.getByRole("tab", { name: /推荐目录/ }));
		expect(await screen.findByTestId("v2-recommended-note")).toBeTruthy();
		expect(screen.getByText("BioMCP（生物医学变异与临床检索）")).toBeTruthy();
		expect(screen.getAllByText("未下载").length).toBeGreaterThan(0);
		expect(screen.getAllByRole("button", { name: "一键安装" }).length).toBeGreaterThan(0);
		expect(screen.getByText("ToolUniverse（2,700+ 科学工具统一入口）")).toBeTruthy();
		expect(screen.getByText("PubMed MCP（NCBI 文献检索与引用）")).toBeTruthy();
		expect(screen.getByText("Jupyter MCP（交互式 Notebook 分析）")).toBeTruthy();
		expect(screen.getByText("R mcptools（Posit 官方 R 会话工具）")).toBeTruthy();
		expect(screen.getByText("Galaxy MCP（公共生信工作流平台）")).toBeTruthy();
	});
});
