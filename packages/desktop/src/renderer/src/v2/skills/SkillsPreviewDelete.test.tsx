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
	path: "/home/u/.pi/agent/skills/my-rna-skill/SKILL.md",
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
	};
	vi.stubGlobal("pi", pi);
	return pi;
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null });
	useSettingsStore.setState({ skills: [userSkill, builtinSkill], refresh: async () => undefined });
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

		const closeBtn = screen.getByTestId("v2-side-toggle");
		expect(closeBtn).toBeTruthy();
		fireEvent.click(closeBtn);
		await waitFor(() => expect(screen.queryByTestId("v2-shell-aside")).toBeNull());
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
