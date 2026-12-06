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
import { useConfirmStore } from "../confirm-store";
import { useBriefStore } from "./brief-store";
import { SkillsView } from "./SkillsView";

vi.stubGlobal("React", React);
vi.mock("../../lib/restart-research-skills", () => ({
	restartForResearchSkillsWithGuard: vi.fn(async () => true),
}));

const userSkill: LoadedSkill = {
	name: "my-rna-skill",
	description: "用户自定义 RNA 分析技能",
	scope: "user",
	source: "auto",
	repository: "https://github.com/example/enclosing-workspace",
	repositoryPath: "skills/my-rna-skill/SKILL.md",
	path: "/home/u/.pi/agent/skills/my-rna-skill/SKILL.md",
	disableModelInvocation: false,
};

const localOnlySkill: LoadedSkill = {
	name: "local-draft-skill",
	description: "纯本地自建技能",
	scope: "user",
	source: "local",
	path: "/home/u/.pi/agent/skills/local-draft-skill/SKILL.md",
	disableModelInvocation: false,
};

const builtinSkill: LoadedSkill = {
	name: "core-builtin",
	description: "随应用提供的内置技能",
	scope: "user",
	source: "@gyoungwe/drone-harness",
	path: "/app/resources/skills/core-builtin/SKILL.md",
	disableModelInvocation: false,
};

const mcpConfig: McpConfigSnapshot = {
	path: "/home/u/.pi/agent/mcp.json",
	cwd: null,
	servers: [
		{
			name: "pubmed",
			transport: "stdio",
			command: "npx pubmed-mcp",
			disabled: false,
			scope: "user",
			sourcePath: "/home/u/.pi/agent/mcp.json",
		},
	],
};

const mcpStatus: McpStatus = {
	version: 1,
	servers: [{ name: "pubmed", status: "connected", toolCount: 4, disabled: false }],
	totalTools: 4,
	totalResources: 0,
	connectedCount: 1,
	disabledCount: 0,
};

function setup() {
	const bridge = botsBridge([bot("main", { name: "蜜蜂", main: true, avatar: "bee" })]);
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
		getResourceBriefs: vi.fn(async () => ({})),
		generateResourceBriefs: vi.fn(async () => ({ status: "unavailable" as const })),
		listPluginSources: vi.fn(async () => []),
		previewFile: vi.fn(async (path: string) => ({
			path,
			name: "SKILL.md",
			mimeType: "text/markdown",
			size: 128,
			kind: "text" as const,
			text: "---\nname: my-rna-skill\ndescription: Frontmatter line\n---\n\n# RNA Pipeline\n\nRuns DESeq2 quality checks.",
		})),
		removeUserSkill: vi.fn(async () => undefined),
		removeMcpServer: vi.fn(async () => ({ ...mcpConfig, servers: [] })),
		setMcpServerEnabled: vi.fn(async () => mcpConfig),
		openResourceExternal: vi.fn(async () => undefined),
		fileAction: vi.fn(async () => null),
		updateInstalledSkill: vi.fn(async () => ({
			name: "my-rna-skill",
			repository: "https://github.com/example/enclosing-workspace",
			updatedFiles: 2,
		})),
		updateResearchSkills: vi.fn(async () => undefined),
		updateSkillRepository: vi.fn(async () => ({
			repository: { id: "r1" },
			changedFiles: [],
			restartedRequired: true,
		})),
	};
	vi.stubGlobal("pi", pi);
	return pi;
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null });
	useSettingsStore.setState({
		skills: [userSkill, localOnlySkill, builtinSkill],
		refresh: async () => undefined,
	});
	useCatalogStore.setState({
		configuredPackages: [{ source: "npm:@gyoungwe/knowledge", scope: "user" }],
		refreshConfiguredPackages: async () => undefined,
	});
	useBotsStore.setState(useBotsStore.getInitialState());
	useBriefStore.setState({ briefs: {}, progress: null });
	useConfirmStore.setState({ pending: null });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("V2 skills — collapsible right preview pane & unified delete", () => {
	it("keeps right preview pane closed by default, opens SKILL.md on row click, and closes cleanly", async () => {
		const pi = setup();
		render(<SkillsView />);
		const row = await screen.findByTestId("v2-cap-skill:my-rna-skill");
		expect(screen.queryByTestId("v2-shell-aside")).toBeNull();

		fireEvent.click(within(row).getByText("my-rna-skill"));
		const aside = await screen.findByTestId("v2-shell-aside");
		expect(pi.previewFile).toHaveBeenCalledWith(userSkill.path, undefined, false);
		expect(within(aside).getByText("用户级")).toBeTruthy();
		expect(await within(aside).findByText(/Runs DESeq2 quality checks/)).toBeTruthy();
		expect(within(aside).queryByText(/Frontmatter line/)).toBeNull();
		// 右栏精简：不再展示 Bot 分配条与简介编辑区
		expect(within(aside).queryByTestId("v2-cap-brief")).toBeNull();
		expect(within(aside).queryByText("Bot 分配")).toBeNull();

		// 来源仓库链接与顶部「仓库 ↗」均可跳转上游仓库
		const expectedRepoUrl = "https://github.com/example/enclosing-workspace/tree/HEAD/skills/my-rna-skill";
		fireEvent.click(within(aside).getByTestId("v2-skill-preview-repo-link"));
		expect(pi.openResourceExternal).toHaveBeenCalledWith(expectedRepoUrl);
		fireEvent.click(within(aside).getByTestId("v2-skill-preview-repo"));
		expect(pi.openResourceExternal).toHaveBeenCalledTimes(2);

		// 「← 关闭」按钮关闭预览栏
		fireEvent.click(within(aside).getByTestId("v2-skill-preview-close"));
		await waitFor(() => expect(screen.queryByTestId("v2-shell-aside")).toBeNull());
	});
});

describe("V2 skills — inline origin links, local labels & update button", () => {
	it("shows inline repo hyperlink and update button for repo skills, and real local origin labels for non-repo skills", async () => {
		const pi = setup();
		render(<SkillsView />);

		// 行内直接显示可点击的仓库超链接 owner/repo ↗
		const originLink = await screen.findByTestId("v2-cap-origin-skill:my-rna-skill");
		expect(originLink.tagName).toBe("BUTTON");
		expect(originLink.textContent).toBe("example/enclosing-workspace ↗");
		fireEvent.click(originLink);
		expect(pi.openResourceExternal).toHaveBeenCalledWith(
			"https://github.com/example/enclosing-workspace/tree/HEAD/skills/my-rna-skill",
		);

		// 行内右侧提供一键「更新」按钮，点击触发 updateInstalledSkill
		const updateBtn = await screen.findByTestId("v2-cap-update-skill:my-rna-skill");
		expect(updateBtn.textContent).toBe("更新");
		fireEvent.click(updateBtn);
		await waitFor(() =>
			expect(pi.updateInstalledSkill).toHaveBeenCalledWith({
				name: "my-rna-skill",
				skillPath: userSkill.path,
				repoUrl: "https://github.com/example/enclosing-workspace/tree/HEAD/skills/my-rna-skill",
			}),
		);

		// 无仓库技能：本地目录显示「本地」，内置技能显示「内置」，不再错误显示「用户自己」
		const localOrigin = await screen.findByTestId("v2-cap-origin-skill:local-draft-skill");
		expect(localOrigin.textContent).toBe("本地");
		expect(screen.queryByTestId("v2-cap-update-skill:local-draft-skill")).toBeNull();
		const builtinOrigin = await screen.findByTestId("v2-cap-origin-skill:core-builtin");
		expect(builtinOrigin.textContent).toBe("内置");

		const localRow = await screen.findByTestId("v2-cap-skill:local-draft-skill");
		fireEvent.click(within(localRow).getByText("local-draft-skill"));
		const aside = await screen.findByTestId("v2-shell-aside");
		expect(within(aside).getByText("技能来源")).toBeTruthy();
		expect(within(aside).getByText("本地目录")).toBeTruthy();
		expect(within(aside).queryByText("用户自己")).toBeNull();
		expect(within(aside).queryByTestId("v2-skill-preview-repo")).toBeNull();

		// 点击仓库技能时右栏底部也包含「更新」按钮
		const repoRow = await screen.findByTestId("v2-cap-skill:my-rna-skill");
		fireEvent.click(within(repoRow).getByText("my-rna-skill"));
		const repoAside = await screen.findByTestId("v2-shell-aside");
		expect(within(repoAside).getByTestId("v2-cap-update-skill:my-rna-skill")).toBeTruthy();
	});

	it("deletes user skill and MCP server only after confirmation", async () => {
		const pi = setup();
		render(<SkillsView />);
		const skillDelete = await screen.findByTestId("v2-cap-delete-skill:my-rna-skill");
		expect(skillDelete.hasAttribute("disabled")).toBe(false);

		fireEvent.click(skillDelete);
		await waitFor(() => expect(useConfirmStore.getState().pending?.danger).toBe(true));
		expect(pi.removeUserSkill).not.toHaveBeenCalled();
		useConfirmStore.getState().settle(true);
		await waitFor(() => expect(pi.removeUserSkill).toHaveBeenCalledWith(userSkill.path, undefined));

		const mcpDelete = await screen.findByTestId("v2-cap-delete-mcp:pubmed");
		fireEvent.click(mcpDelete);
		await waitFor(() => expect(useConfirmStore.getState().pending?.danger).toBe(true));
		useConfirmStore.getState().settle(true);
		await waitFor(() => expect(pi.removeMcpServer).toHaveBeenCalledWith("pubmed", undefined));
	});

	it("disables delete with tooltip for builtin skills, connectors, and bundled plugins", async () => {
		setup();
		render(<SkillsView />);
		for (const id of ["skill:core-builtin", "connector:zotero", "plugin:user:npm:@gyoungwe/knowledge"]) {
			const btn = await screen.findByTestId(`v2-cap-delete-${id}`);
			expect(btn.hasAttribute("disabled")).toBe(true);
			expect(btn.getAttribute("title")).toBe("内置项随应用提供，不可删除");
		}
	});
});

describe("SkillsView repository URL sanitization", () => {
	it("sanitizes traversal repositoryPath segments and rejects control-char URLs", async () => {
		const pi = setup();
		useSettingsStore.setState({
			skills: [
				{
					...userSkill,
					name: "traversal-skill",
					repository: "https://github.com/example/repo",
					repositoryPath: "../../etc/passwd",
				},
				{
					...userSkill,
					name: "ctrl-skill",
					repository: "https://github.com/example/repo\r\n",
				},
			],
		});
		render(<SkillsView />);
		fireEvent.click(await screen.findByTestId("v2-cap-repo-skill:traversal-skill"));
		expect(pi.openResourceExternal).toHaveBeenCalledWith("https://github.com/example/repo");
		const ctrlBtn = await screen.findByTestId("v2-cap-repo-skill:ctrl-skill");
		expect(ctrlBtn.hasAttribute("disabled")).toBe(true);
	});
});
