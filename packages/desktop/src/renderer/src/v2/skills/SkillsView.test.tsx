// @vitest-environment jsdom
import type {
	LoadedSkill,
	McpConfigSnapshot,
	McpStatus,
	ResourceBriefGeneration,
	ResourceBriefInput,
	ResourceBriefView,
} from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

const mcpConfig: McpConfigSnapshot = {
	path: "/home/u/.pi/agent/mcp.json",
	cwd: null,
	servers: [
		{ name: "pubmed", transport: "stdio", command: "npx", disabled: false, scope: "user", sourcePath: "/m" },
	],
};
const mcpStatus: McpStatus = {
	version: 1,
	servers: [{ name: "pubmed", status: "connected", toolCount: 3, disabled: false }],
	totalTools: 3,
	totalResources: 0,
	connectedCount: 1,
	disabledCount: 0,
};
const SHA = "a".repeat(64);
const COMMIT = "c".repeat(40);
const GIT_URL = "https://github.com/org/pi-figure-audit.git";
const FIRST_PARTY =
	"@gyoungwe/knowledge is a first-party Drone package name; install it from its verified Release instead";
const gitPreview = {
	packageName: "pi-figure-audit",
	version: "1.2.0",
	kind: "git" as const,
	source: GIT_URL,
	ref: "v1",
	commit: COMMIT,
	contentSha256: "d".repeat(64),
	integrity: COMMIT,
	extensions: ["extensions/audit.ts"],
	skills: [],
	dependencies: ["sharp"],
	files: 12,
	bytes: 40_960,
	conflict: null,
};

function setup() {
	const bridge = botsBridge([
		bot("main", { name: "蜜蜂", main: true, avatar: "bee" }),
		bot("literature", { name: "蜻蜓", avatar: "dragonfly" }),
		bot("analysis", { name: "独角仙", avatar: "beetle", skills: [] }),
		bot("scout", { name: "侦察" }),
	]);
	const pi = {
		...bridge,
		listSkillRepositories: vi.fn(async () => []),
		getMcpConfig: vi.fn(async () => mcpConfig),
		getMcpStatus: vi.fn(async () => mcpStatus),
		getZoteroStatus: vi.fn(async () => ({ command: null, localApiReachable: true })),
		getInstitutionalStatus: vi.fn(async () => {
			throw new Error("offline");
		}),
		onMcpEvent: vi.fn(() => () => undefined),
		getResourceBriefs: vi.fn(
			async (_items: ResourceBriefInput[]): Promise<Record<string, ResourceBriefView>> => ({}),
		),
		generateResourceBriefs: vi.fn(
			async (_items: ResourceBriefInput[]): Promise<ResourceBriefGeneration> => ({ status: "unavailable" }),
		),
		setResourceBrief: vi.fn(
			async (_key: string, zh: string): Promise<ResourceBriefView | null> =>
				zh ? { zh, source: "user", fresh: true, updatedAt: 2 } : null,
		),
		previewSkillUrl: vi.fn(async (url: string) => ({
			url,
			finalUrl: `${url}?final`,
			sha256: SHA,
			bytes: 10,
			name: "cellchat",
			description: "配体受体分析",
		})),
		addSkillRepository: vi.fn(async () => ({ id: "r1", name: "cellchat" })),
		installPackage: vi.fn(),
		latestPackageVersions: vi.fn(async (names: string[]) =>
			Object.fromEntries(names.map((n) => [n, "2.3.0"])),
		),
		listPluginSources: vi.fn(async () => []),
		previewPluginSource: vi.fn(async () => gitPreview),
		installPluginSource: vi.fn(async () => ({
			receipt: {
				operation: "install" as const,
				packageName: "pi-figure-audit",
				source: "/apps/plugin-sources/pi-figure-audit",
				scope: "user" as const,
				status: "succeeded" as const,
				effect: "app-restart" as const,
				events: [],
			},
		})),
	};
	vi.stubGlobal("pi", pi);
	return pi;
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null });
	useSettingsStore.setState({ skills: [skill("alpha"), skill("beta")], refresh: async () => undefined });
	useCatalogStore.setState({ configuredPackages: [], refreshConfiguredPackages: async () => undefined });
	useBotsStore.setState(useBotsStore.getInitialState());
	useBriefStore.getState().resetAttempts();
	useBriefStore.setState({ briefs: {}, progress: null });
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const rowOf = async (id: string) => within(await screen.findByTestId(`v2-cap-${id}`));
const lastDraft = (pi: ReturnType<typeof setup>) => pi.saveBot.mock.calls.at(-1)?.[0];

describe("V2 skills and connections — bot light-up strip", () => {
	it("lighting a skill on a child bot writes lightweight capability override without copying builtin", async () => {
		const pi = setup();
		render(<SkillsView />);
		const row = await rowOf("skill:alpha");
		fireEvent.click(await row.findByRole("button", { name: "蜻蜓 · 未分配（点击点亮开通）" }));
		await waitFor(() => expect(pi.updateBotCapabilities).toHaveBeenCalled());
		expect(pi.copyBuiltinBot).not.toHaveBeenCalled();
		expect(pi.updateBotCapabilities).toHaveBeenCalledWith({
			botId: "literature",
			addSkills: ["alpha"],
		});
		// scout 不拿技能
		expect(row.queryByRole("button", { name: /侦察/ })).toBeNull();
	});

	it("unlighting a skill on the main bot records removeSkills in lightweight override", async () => {
		const pi = setup();
		render(<SkillsView />);
		const row = await rowOf("skill:alpha");
		fireEvent.click(await row.findByRole("button", { name: "蜜蜂 · 默认全量（主 Bot，点击取消）" }));
		await waitFor(() =>
			expect(pi.updateBotCapabilities).toHaveBeenCalledWith({
				botId: "main",
				removeSkills: ["alpha"],
			}),
		);
	});

	it("cannot unlight the last MCP server of a bot", async () => {
		setup();
		render(<SkillsView />);
		const row = await rowOf("mcp:pubmed");
		const button = await row.findByRole("button", { name: /蜜蜂 至少要保留一个 MCP 服务/ });
		expect(button.hasAttribute("disabled")).toBe(true);
		expect(button.getAttribute("aria-pressed")).toBe("true");
	});

	it("lighting a connector adds its whole tool set", async () => {
		const pi = setup();
		render(<SkillsView />);
		const row = await rowOf("connector:zotero");
		fireEvent.click(await row.findByRole("button", { name: "蜻蜓 · 未分配（点击点亮开通）" }));
		await waitFor(() => expect(pi.saveBot).toHaveBeenCalled());
		expect(lastDraft(pi)?.tools).toEqual([
			"read",
			"grep",
			"research_zotero_status",
			"research_zotero_save",
			"research_zotero_update",
		]);
	});

	it("lists no bot built-in tools; they live folded on each bot's page", async () => {
		setup();
		render(<SkillsView />);
		await rowOf("skill:alpha");
		expect(screen.queryByRole("button", { name: /^其他/ })).toBeNull();
		expect(screen.queryByTestId("v2-cap-tool:read")).toBeNull();
	});

	it("「全部」 lights every eligible bot that is not lit yet", async () => {
		const pi = setup();
		render(<SkillsView />);
		const row = await rowOf("skill:alpha");
		await row.findByRole("button", { name: "蜻蜓 · 未分配（点击点亮开通）" });
		fireEvent.click(row.getByRole("button", { name: "全部" }));
		await waitFor(() => expect(pi.updateBotCapabilities).toHaveBeenCalledTimes(2));
		const patches = pi.updateBotCapabilities.mock.calls.map(([patch]) => [patch.botId, patch.addSkills]);
		expect(patches).toEqual([
			["literature", ["alpha"]],
			["analysis", ["alpha"]],
		]);
	});
});

describe("V2 skills and connections — Pi plugins per bot", () => {
	it("lights a third-party plugin on a child bot by package name; first-party ones have no strip", async () => {
		useCatalogStore.setState({
			configuredPackages: [
				{ source: "npm:pi-plot@2.0.0", scope: "user" },
				{ source: "npm:@gyoungwe/knowledge", scope: "user" },
			],
		});
		const pi = setup();
		render(<SkillsView />);
		const row = await rowOf("plugin:user:npm:pi-plot@2.0.0");
		expect(row.getByRole("button", { name: "蜜蜂 · 已分配（点击取消）" })).toBeTruthy();
		fireEvent.click(row.getByRole("button", { name: "蜻蜓 · 未分配（点击点亮开通）" }));
		await waitFor(() =>
			expect(pi.updateBotCapabilities).toHaveBeenCalledWith({
				botId: "literature",
				addExtensions: ["pi-plot"],
			}),
		);
		const official = await rowOf("plugin:user:npm:@gyoungwe/knowledge");
		expect(official.getByText("内置工具库插件，所有助手可用")).toBeTruthy();
		expect(official.queryByRole("button", { name: "全部" })).toBeNull();
	});
});

describe("V2 skills and connections — install", () => {
	it("adds a single SKILL.md only after previewing it, with the previewed SHA-256", async () => {
		const pi = setup();
		render(<SkillsView />);
		fireEvent.click(screen.getByRole("button", { name: "从 URL 添加" }));
		const modal = within(await screen.findByTestId("v2-url-modal"));
		const url = "https://raw.example.org/skills/cellchat/SKILL.md";
		fireEvent.change(modal.getByLabelText("链接"), { target: { value: url } });
		fireEvent.change(modal.getByLabelText("许可协议"), { target: { value: "MIT" } });
		fireEvent.click(modal.getByRole("button", { name: "读取并核对" }));
		expect(await modal.findByText(SHA)).toBeTruthy();
		expect(pi.addSkillRepository).not.toHaveBeenCalled();
		fireEvent.click(modal.getByRole("button", { name: "添加至内置工具库" }));
		await waitFor(() =>
			expect(pi.addSkillRepository).toHaveBeenCalledWith({
				kind: "url",
				source: `${url}?final`,
				license: "MIT",
				sha256: SHA,
			}),
		);
		expect(pi.previewSkillUrl).toHaveBeenCalledWith(url);
	});

	it("installs a git plugin only after previewing it, sending back the previewed integrity", async () => {
		const pi = setup();
		render(<SkillsView />);
		fireEvent.click(screen.getByRole("button", { name: /添加插件/ }));
		const modal = within(await screen.findByTestId("v2-plugin-modal"));
		fireEvent.click(modal.getByRole("button", { name: "Git 仓库" }));
		fireEvent.change(modal.getByLabelText(/Git 仓库地址/), { target: { value: GIT_URL } });
		fireEvent.change(modal.getByLabelText(/分支或标签/), { target: { value: "v1" } });
		fireEvent.click(modal.getByRole("button", { name: "读取并核对" }));
		const preview = within(await modal.findByTestId("v2-plugin-preview"));
		expect(preview.getByText("pi-figure-audit · 1.2.0")).toBeTruthy();
		expect(preview.getByText(COMMIT)).toBeTruthy();
		expect(preview.getByText("extensions/audit.ts")).toBeTruthy();
		expect(preview.getByText("sharp")).toBeTruthy();
		expect(pi.installPluginSource).not.toHaveBeenCalled();
		fireEvent.click(modal.getByRole("button", { name: "安装插件" }));
		await waitFor(() =>
			expect(pi.installPluginSource).toHaveBeenCalledWith({ kind: "git", url: GIT_URL, ref: "v1" }, COMMIT),
		);
		expect(pi.previewPluginSource).toHaveBeenCalledWith({ kind: "git", url: GIT_URL, ref: "v1" });
		expect(pi.installPackage).not.toHaveBeenCalled();
	});

	it("shows the host's first-party refusal plainly and offers no install", async () => {
		const pi = setup();
		pi.previewPluginSource.mockRejectedValueOnce(new Error(FIRST_PARTY));
		render(<SkillsView />);
		fireEvent.click(screen.getByRole("button", { name: /添加插件/ }));
		const modal = within(await screen.findByTestId("v2-plugin-modal"));
		fireEvent.click(modal.getByRole("button", { name: "本地扩展 (.ts)" }));
		fireEvent.change(modal.getByLabelText(/或插件目录/), { target: { value: "/lab/knowledge" } });
		fireEvent.click(modal.getByRole("button", { name: "读取并核对" }));
		expect(await modal.findByText(FIRST_PARTY)).toBeTruthy();
		expect(pi.previewPluginSource).toHaveBeenCalledWith({ kind: "local", path: "/lab/knowledge" });
		expect(modal.queryByRole("button", { name: "安装插件" })).toBeNull();
	});
});

const view = (zh: string, fresh = true): ResourceBriefView => ({ zh, source: "model", fresh, updatedAt: 1 });

describe("V2 skills and connections — Chinese briefs", () => {
	it("shows a fresh brief as the row text with the original on hover, and the original when stale", async () => {
		const pi = setup();
		pi.getResourceBriefs.mockResolvedValue({
			"skill:alpha": view("做单细胞聚类"),
			"skill:beta": view("旧的简介", false),
		});
		render(<SkillsView />);
		const alpha = await rowOf("skill:alpha");
		const text = await alpha.findByText("做单细胞聚类");
		expect(text.getAttribute("title")).toBe("alpha 的说明");
		expect((await rowOf("skill:beta")).getByText("beta 的说明")).toBeTruthy();
	});

	it("fills missing and stale briefs in the background in one small batch", async () => {
		const pi = setup();
		let finish: (value: ResourceBriefGeneration) => void = () => undefined;
		pi.generateResourceBriefs.mockImplementationOnce(
			() => new Promise<ResourceBriefGeneration>((resolve) => (finish = resolve)),
		);
		render(<SkillsView />);
		expect(await screen.findByText("正在生成中文简介 0/3")).toBeTruthy();
		const [batch] = pi.generateResourceBriefs.mock.calls[0] ?? [[]];
		expect(batch.map((item) => `${item.kind}:${item.id}`)).toEqual([
			"skill:alpha",
			"skill:beta",
			"mcp:pubmed",
		]);
		finish({
			status: "ok",
			results: [
				{ key: "skill:alpha", brief: view("做单细胞聚类") },
				{ key: "skill:beta", error: "brief-rejected" },
				{ key: "mcp:pubmed", brief: view("检索 PubMed 文献") },
			],
		});
		expect(await (await rowOf("mcp:pubmed")).findByText("检索 PubMed 文献")).toBeTruthy();
		await waitFor(() => expect(screen.queryByText(/正在生成中文简介/)).toBeNull());
		expect((await rowOf("skill:beta")).getByText("beta 的说明")).toBeTruthy();
		expect(pi.generateResourceBriefs).toHaveBeenCalledTimes(1);
	});
});

describe("V2 skills and connections — Chinese briefs: unavailable, edits and installs", () => {
	it("does nothing more when no light summary model is configured", async () => {
		const pi = setup();
		render(<SkillsView />);
		await waitFor(() => expect(pi.generateResourceBriefs).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(screen.queryByText(/正在生成中文简介/)).toBeNull());
		expect((await rowOf("skill:alpha")).getByText("alpha 的说明")).toBeTruthy();
		expect(pi.generateResourceBriefs).toHaveBeenCalledTimes(1);
	});

	it("lets the user rewrite a brief in the manage drawer", async () => {
		const pi = setup();
		pi.getResourceBriefs.mockResolvedValue({ "skill:alpha": view("做单细胞聚类") });
		render(<SkillsView />);
		const row = await rowOf("skill:alpha");
		await row.findByText("做单细胞聚类");
		fireEvent.click(row.getByRole("button", { name: "管理" }));
		const drawer = within(await row.findByTestId("v2-cap-brief"));
		expect(drawer.getByText("alpha 的说明")).toBeTruthy();
		fireEvent.change(drawer.getByLabelText("中文简介"), { target: { value: "我自己的说法" } });
		fireEvent.click(drawer.getByRole("button", { name: "保存简介" }));
		await waitFor(() => expect(pi.setResourceBrief).toHaveBeenCalledWith("skill:alpha", "我自己的说法"));
		expect(await row.findByText("我自己的说法", { selector: ".v2-cap-desc" })).toBeTruthy();
	});

	it("asks for a brief for a SKILL.md as soon as it is added", async () => {
		const pi = setup();
		render(<SkillsView />);
		await waitFor(() => expect(pi.generateResourceBriefs).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByRole("button", { name: "从 URL 添加" }));
		const modal = within(await screen.findByTestId("v2-url-modal"));
		fireEvent.change(modal.getByLabelText("链接"), { target: { value: "https://x.org/SKILL.md" } });
		fireEvent.change(modal.getByLabelText("许可协议"), { target: { value: "MIT" } });
		fireEvent.click(modal.getByRole("button", { name: "读取并核对" }));
		await modal.findByText(SHA);
		fireEvent.click(modal.getByRole("button", { name: "添加至内置工具库" }));
		await waitFor(() => expect(pi.generateResourceBriefs).toHaveBeenCalledTimes(2));
		expect(pi.generateResourceBriefs.mock.calls[1]?.[0][0]).toEqual({
			kind: "skill",
			id: "cellchat",
			name: "cellchat",
			description: "配体受体分析",
		});
	});
});
