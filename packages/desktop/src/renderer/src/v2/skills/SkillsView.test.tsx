// @vitest-environment jsdom
import type { LoadedSkill, McpConfigSnapshot, McpStatus } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bot, botsBridge } from "../../components/bots/fixtures/bot-fixtures";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useCatalogStore } from "../../stores/catalog";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { SkillsView } from "./SkillsView";

vi.stubGlobal("React", React);
vi.mock("../../lib/restart-research-skills", () => ({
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
		listPluginSources: vi.fn(async () => []),
		previewPluginSource: vi.fn(async () => gitPreview),
		installPluginSource: vi.fn(async () => ({
			receipt: {
				operation: "install" as const,
				packageName: "pi-figure-audit",
				source: "/apps/plugin-sources/pi-figure-audit",
				scope: "user" as const,
				status: "succeeded" as const,
				effect: "next-session" as const,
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
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

const rowOf = async (id: string) => within(await screen.findByTestId(`v2-cap-${id}`));
const lastDraft = (pi: ReturnType<typeof setup>) => pi.saveBot.mock.calls.at(-1)?.[0];

describe("V2 skills and connections — bot light-up strip", () => {
	it("lighting a skill on a child bot writes it into that bot's skills", async () => {
		const pi = setup();
		render(<SkillsView />);
		const row = await rowOf("skill:alpha");
		fireEvent.click(await row.findByRole("button", { name: "蜻蜓 · 未分配（点击点亮开通）" }));
		await waitFor(() => expect(pi.saveBot).toHaveBeenCalled());
		expect(pi.copyBuiltinBot).toHaveBeenCalledWith("literature");
		expect(lastDraft(pi)).toMatchObject({ id: "literature", skills: ["alpha"] });
		// scout 不拿技能
		expect(row.queryByRole("button", { name: /侦察/ })).toBeNull();
	});

	it("unlighting a skill on the main bot writes the full skill list minus that one", async () => {
		const pi = setup();
		render(<SkillsView />);
		const row = await rowOf("skill:alpha");
		fireEvent.click(await row.findByRole("button", { name: "蜜蜂 · 已分配（点击取消）" }));
		await waitFor(() => expect(lastDraft(pi)).toMatchObject({ id: "main", skills: ["beta"] }));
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

	it("「全部」 lights every eligible bot that is not lit yet", async () => {
		const pi = setup();
		render(<SkillsView />);
		const row = await rowOf("skill:alpha");
		await row.findByRole("button", { name: "蜻蜓 · 未分配（点击点亮开通）" });
		fireEvent.click(row.getByRole("button", { name: "全部" }));
		await waitFor(() => expect(pi.saveBot).toHaveBeenCalledTimes(2));
		const saved = pi.saveBot.mock.calls.map(([draft]) => [draft.id, draft.skills]);
		expect(saved).toEqual([
			["literature", ["alpha"]],
			["analysis", ["alpha"]],
		]);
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
		fireEvent.click(modal.getByRole("button", { name: "添加至宿主库" }));
		await waitFor(() =>
			expect(pi.addSkillRepository).toHaveBeenCalledWith({
				kind: "url",
				source: url,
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
		fireEvent.change(modal.getByLabelText(/扩展文件（.ts / .js）或插件目录/), { target: { value: "/lab/knowledge" } });
		fireEvent.click(modal.getByRole("button", { name: "读取并核对" }));
		expect(await modal.findByText(FIRST_PARTY)).toBeTruthy();
		expect(pi.previewPluginSource).toHaveBeenCalledWith({ kind: "local", path: "/lab/knowledge" });
		expect(modal.queryByRole("button", { name: "安装插件" })).toBeNull();
	});
});
