// @vitest-environment jsdom
import type { LoadedSkill } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bot, botsBridge } from "../../components/bots/fixtures/bot-fixtures";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useCatalogStore } from "../../stores/catalog";
import { useResearchSkillUpdateStore } from "../../stores/research-skill-update";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useUpdateStore } from "../../stores/update";
import { useBriefStore } from "./brief-store";
import { SkillsView } from "./SkillsView";

vi.stubGlobal("React", React);
vi.mock("../../lib/restart-research-skills", () => ({
	restartForResearchSkillsWithGuard: vi.fn(async () => true),
}));

const droneBuiltinSkill: LoadedSkill = {
	name: "drone-core-workflow",
	description: "Drone 内置科研工作流技能",
	scope: "user",
	source: "@gyoungwe/drone-harness",
	path: "/app/resources/skills/drone-core-workflow/SKILL.md",
	disableModelInvocation: false,
};

const thirdPartySkillA: LoadedSkill = {
	name: "tdd",
	description: "Test-driven development skill",
	scope: "user",
	source: "auto",
	repository: "https://github.com/mattpocock/skills",
	repositoryPath: "skills/tdd/SKILL.md",
	path: "/home/u/.agents/skills/tdd/SKILL.md",
	disableModelInvocation: false,
};

const thirdPartySkillB: LoadedSkill = {
	name: "grilling",
	description: "Stress-test plans",
	scope: "user",
	source: "auto",
	repository: "https://github.com/mattpocock/skills",
	repositoryPath: "skills/grilling/SKILL.md",
	path: "/home/u/.agents/skills/grilling/SKILL.md",
	disableModelInvocation: false,
};

const localSkill: LoadedSkill = {
	name: "lab-protocol",
	description: "本地实验室操作规程",
	scope: "user",
	source: "local",
	path: "/home/u/.pi/agent/skills/lab-protocol/SKILL.md",
	disableModelInvocation: false,
};

function createBridge() {
	const bridge = botsBridge([bot("main", { name: "蜜蜂", main: true, avatar: "bee" })]);
	const pi = {
		...bridge,
		listSkillRepositories: vi.fn(async () => []),
		getResearchSkillStatus: vi.fn(async () => ({
			phase: "idle" as const,
			packs: [
				{
					id: "nature" as const,
					repository: "Yuan1z0825/nature-skills",
					installedCommit: null,
					skillCount: 0,
				},
			],
		})),
		checkResearchSkills: vi.fn(async () => undefined),
		updateResearchSkills: vi.fn(async () => undefined),
		checkForUpdates: vi.fn(async () => undefined),
		downloadUpdate: vi.fn(async () => undefined),
		openResourceExternal: vi.fn(async () => undefined),
		previewFile: vi.fn(async (path: string) => ({
			path,
			name: "SKILL.md",
			mimeType: "text/markdown",
			size: 64,
			kind: "text" as const,
			text: "# Skill Body\n\nDetailed guidance.",
		})),
		getMcpConfig: vi.fn(async () => ({ path: "/home/u/.pi/agent/mcp.json", cwd: null, servers: [] })),
		getMcpStatus: vi.fn(async () => ({
			version: 1,
			servers: [],
			totalTools: 0,
			totalResources: 0,
			connectedCount: 0,
			disabledCount: 0,
		})),
		getZoteroStatus: vi.fn(async () => ({ command: null, localApiReachable: true })),
		getInstitutionalStatus: vi.fn(async () => ({ config: { configured: false } })),
		onMcpEvent: vi.fn(() => () => undefined),
		getResourceBriefs: vi.fn(async () => ({})),
		generateResourceBriefs: vi.fn(async () => ({ status: "unavailable" as const })),
		listPluginSources: vi.fn(async () => []),
	};
	vi.stubGlobal("pi", pi);
	return pi;
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null });
	useSettingsStore.setState({
		skills: [droneBuiltinSkill, thirdPartySkillA, thirdPartySkillB, localSkill],
		refresh: async () => undefined,
	});
	useCatalogStore.setState({ configuredPackages: [], refreshConfiguredPackages: async () => undefined });
	useBotsStore.setState(useBotsStore.getInitialState());
	useBriefStore.setState({ briefs: {}, progress: null });
	useResearchSkillUpdateStore.setState({ state: null });
	useUpdateStore.setState({ state: null });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("V2 skills — two-level repository directory", () => {
	it("groups skills by source repository with Gyoungwe/Drone as first-party heading and unified update buttons", async () => {
		const pi = createBridge();
		render(<SkillsView />);

		// 我们自己的内置技能组：一级标题为 Gyoungwe/Drone + 内置源小标 + 统一「检查更新 / 更新」排版
		const droneGroupEl = await screen.findByTestId("v2-repo-group-repo:gyoungwe/drone");
		const droneGroup = within(droneGroupEl);
		expect(droneGroup.getByRole("heading", { level: 3, name: "Gyoungwe/Drone" })).toBeTruthy();
		expect(droneGroup.getByText("内置源")).toBeTruthy();
		expect(droneGroup.getByTestId("v2-cap-skill:drone-core-workflow")).toBeTruthy();

		fireEvent.click(droneGroup.getByTestId("v2-repo-link-repo:gyoungwe/drone"));
		expect(pi.openResourceExternal).toHaveBeenCalledWith("https://github.com/Gyoungwe/Drone");

		fireEvent.click(droneGroup.getByRole("button", { name: "检查更新" }));
		await waitFor(() => expect(pi.checkForUpdates).toHaveBeenCalledOnce());

		useUpdateStore.setState({ state: { phase: "available", version: "1.9.0", manual: false } });
		const droneUpdateBtn = droneGroup.getByRole("button", { name: "更新" });
		await waitFor(() => expect(droneUpdateBtn.className).toContain("v2-btn--primary"));
		fireEvent.click(droneUpdateBtn);
		await waitFor(() => expect(pi.downloadUpdate).toHaveBeenCalledOnce());

		// 第三方仓库自动聚合：mattpocock/skills 下包含 tdd 与 grilling 两条二级技能
		const mpGroup = within(await screen.findByTestId("v2-repo-group-repo:mattpocock/skills"));
		expect(mpGroup.getByRole("heading", { level: 3, name: "mattpocock/skills" })).toBeTruthy();
		expect(mpGroup.getByTestId("v2-cap-skill:tdd")).toBeTruthy();
		expect(mpGroup.getByTestId("v2-cap-skill:grilling")).toBeTruthy();

		// 点击二级技能照常在右边栏预览 SKILL.md
		fireEvent.click(within(mpGroup.getByTestId("v2-cap-skill:tdd")).getByText("tdd"));
		const aside = await screen.findByTestId("v2-shell-aside");
		expect(await within(aside).findByText(/Detailed guidance/)).toBeTruthy();

		// 未下载的内置上游源在一级标题下展示二级占位说明
		const natureGroup = within(await screen.findByTestId("v2-cap-builtin-repo:nature"));
		expect(natureGroup.getByRole("heading", { level: 3, name: "Yuan1z0825/nature-skills" })).toBeTruthy();
		expect(natureGroup.getByText(/尚未下载 · 点击上方「安装」按需写入 ~\/\.pi\/agent\/skills/)).toBeTruthy();

		// 纯本地技能归入「本地技能」一级组
		const localGroup = within(await screen.findByTestId("v2-repo-group-local"));
		expect(localGroup.getByRole("heading", { level: 3, name: "本地技能" })).toBeTruthy();
		expect(localGroup.getByTestId("v2-cap-skill:lab-protocol")).toBeTruthy();
	});
});

describe("V2 skills — directory bar filtering & nested nature-skills", () => {
	it("filters repository groups via the top repository directory bar and toggles collapse", async () => {
		createBridge();
		render(<SkillsView />);

		const dirBar = within(await screen.findByTestId("v2-skill-repo-dir"));
		expect(dirBar.getByRole("button", { name: /全部仓库/ })).toBeTruthy();
		expect(dirBar.getByTestId("v2-repo-dir-repo:gyoungwe/drone")).toBeTruthy();
		expect(dirBar.getByTestId("v2-repo-dir-repo:mattpocock/skills")).toBeTruthy();

		// 点击 mattpocock/skills 胶囊只显示该仓库分组
		fireEvent.click(dirBar.getByTestId("v2-repo-dir-repo:mattpocock/skills"));
		expect(screen.getByTestId("v2-repo-group-repo:mattpocock/skills")).toBeTruthy();
		expect(screen.queryByTestId("v2-repo-group-repo:gyoungwe/drone")).toBeNull();
		expect(screen.queryByTestId("v2-repo-group-local")).toBeNull();

		// 点回「全部仓库」恢复所有分组
		fireEvent.click(dirBar.getByRole("button", { name: /全部仓库/ }));
		expect(screen.getByTestId("v2-repo-group-repo:gyoungwe/drone")).toBeTruthy();
		expect(screen.getByTestId("v2-repo-group-local")).toBeTruthy();

		// 点击折叠按钮收起/展开二级技能列表
		const mpSection = screen.getByTestId("v2-repo-group-repo:mattpocock/skills");
		const toggleBtn = mpSection.querySelector<HTMLButtonElement>(".v2-repo-toggle");
		expect(toggleBtn?.getAttribute("aria-expanded")).toBe("true");
		if (toggleBtn) fireEvent.click(toggleBtn);
		expect(toggleBtn?.getAttribute("aria-expanded")).toBe("false");
		expect(mpSection.querySelector(".v2-repo-body")?.hasAttribute("hidden")).toBe(true);
	});

	it("nests installed nature-skills entries directly under Yuan1z0825/nature-skills once downloaded", async () => {
		createBridge();
		useSettingsStore.setState({
			skills: [
				{
					name: "nature-writing",
					description: "Draft Nature-style manuscripts",
					scope: "user",
					source: "local",
					path: "/home/u/.pi/agent/skills/nature-writing/SKILL.md",
					disableModelInvocation: false,
				},
			],
			refresh: async () => undefined,
		});
		render(<SkillsView />);

		const natureGroup = within(await screen.findByTestId("v2-cap-builtin-repo:nature"));
		expect(natureGroup.getByTestId("v2-cap-skill:nature-writing")).toBeTruthy();
		expect(natureGroup.queryByText(/尚未下载/)).toBeNull();
	});
});
