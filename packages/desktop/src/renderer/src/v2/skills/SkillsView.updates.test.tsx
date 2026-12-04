// @vitest-environment jsdom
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
import { useBriefStore } from "./brief-store";
import { SkillsView } from "./SkillsView";

vi.stubGlobal("React", React);
vi.mock("../../lib/restart-research-skills", () => ({
	restartForResearchSkillsWithGuard: vi.fn(async () => true),
}));

function createBridge() {
	const bridge = botsBridge([bot("main", { name: "蜜蜂", main: true, avatar: "bee" })]);
	const pi = {
		...bridge,
		listSkillRepositories: vi.fn(async () => []),
		checkSkillRepository: vi.fn(async (id: string) => ({
			repository: { id, name: "lab-skills" },
			changedFiles: ["skills/a/SKILL.md"],
		})),
		updateSkillRepository: vi.fn(async (id: string) => ({
			repository: { id, name: "lab-skills" },
			changedFiles: ["skills/a/SKILL.md"],
			restartedRequired: true as const,
		})),
		getResearchSkillStatus: vi.fn(async () => ({
			phase: "idle" as const,
			packs: [
				{
					id: "nature" as const,
					repository: "Yuan1z0825/nature-skills",
					installedCommit: null,
					skillCount: 0,
				},
				{
					id: "scientific" as const,
					repository: "K-Dense-AI/scientific-agent-skills",
					installedCommit: null,
					skillCount: 0,
				},
			],
		})),
		checkResearchSkills: vi.fn(async () => undefined),
		updateResearchSkills: vi.fn(async () => undefined),
		getMcpConfig: vi.fn(async () => ({ path: "/mcp.json", cwd: null, servers: [] })),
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
		setResourceBrief: vi.fn(async () => null),
		listPluginSources: vi.fn(async () => []),
	};
	vi.stubGlobal("pi", pi);
	return pi;
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null });
	useSettingsStore.setState({ skills: [], refresh: async () => undefined });
	useCatalogStore.setState({ configuredPackages: [], refreshConfiguredPackages: async () => undefined });
	useBotsStore.setState(useBotsStore.getInitialState());
	useBriefStore.setState({ briefs: {}, progress: null });
	useResearchSkillUpdateStore.setState({ state: null });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("V2 skills — manual research packs & custom repo updates", () => {
	it("shows official research packs bar without auto-checking network, and triggers explicit check/update", async () => {
		const pi = createBridge();
		render(<SkillsView />);
		const bar = within(await screen.findByTestId("v2-official-research-packs"));
		expect(bar.getByText("官方研究技能包")).toBeTruthy();
		expect(pi.checkResearchSkills).not.toHaveBeenCalled();

		fireEvent.click(bar.getByRole("button", { name: "检查更新" }));
		await waitFor(() => expect(pi.checkResearchSkills).toHaveBeenCalledOnce());

		fireEvent.click(bar.getByRole("button", { name: "安装 / 更新" }));
		await waitFor(() => expect(pi.updateResearchSkills).toHaveBeenCalledOnce());
	});

	it("exposes Check updates and Update actions on custom skill repository rows", async () => {
		const pi = createBridge();
		pi.listSkillRepositories.mockResolvedValue([
			{
				id: "repo-1",
				name: "lab-skills",
				kind: "git",
				source: "https://github.com/example/lab-skills.git",
				license: "MIT",
				status: "update-available",
				skillCount: 3,
				updateAvailable: true,
			},
		] as never);
		render(<SkillsView />);
		const row = within(await screen.findByTestId("v2-cap-repo:repo-1"));
		fireEvent.click(row.getByRole("button", { name: "检查更新" }));
		await waitFor(() => expect(pi.checkSkillRepository).toHaveBeenCalledWith("repo-1"));

		fireEvent.click(row.getByRole("button", { name: "更新" }));
		await waitFor(() => expect(pi.updateSkillRepository).toHaveBeenCalledWith("repo-1"));
	});
});
