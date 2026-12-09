// @vitest-environment jsdom
import type { LoadedSkill } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

vi.mock("../../lib/install-update-app", () => ({
	restartForResearchSkillsWithGuard: vi.fn(async () => true),
}));

const bioSkillA: LoadedSkill = {
	name: "scanpy-clustering",
	description: "Single-cell RNA-seq clustering with Scanpy",
	scope: "user",
	source: "local",
	domain: "single-cell-omics",
	repository: "https://github.com/GPTomics/bioSkills",
	path: "/home/u/.pi/agent/skills/research-packs/bioskills/scanpy-clustering/SKILL.md",
	disableModelInvocation: false,
};

const bioSkillB: LoadedSkill = {
	name: "deseq2-analysis",
	description: "Bulk RNA-seq differential expression analysis",
	scope: "user",
	source: "local",
	domain: "single-cell-omics",
	repository: "https://github.com/GPTomics/bioSkills",
	path: "/home/u/.pi/agent/skills/research-packs/bioskills/deseq2-analysis/SKILL.md",
	disableModelInvocation: false,
};

function createBridge(overrides: { hasOverrides?: boolean } = {}) {
	const bridge = botsBridge([
		bot("main", {
			name: "蜜蜂",
			main: true,
			avatar: "bee",
			playbooks: ["main-delegate", "main-deliver"],
		}),
		bot("analysis", {
			name: "分析",
			avatar: "beetle",
			playbooks: ["differential-expression"],
			skills: ["differential-expression", "scanpy-clustering"],
			autoSkills: ["scanpy-clustering"],
			...(overrides.hasOverrides ? { hasCapabilityOverrides: true } : {}),
		}),
		bot("literature", {
			name: "文献",
			avatar: "dragonfly",
			playbooks: ["literature-quick-check"],
			skills: ["literature-quick-check"],
		}),
	]);
	const pi = {
		...bridge,
		listSkillRepositories: vi.fn(async () => []),
		getResearchSkillStatus: vi.fn(async () => ({ phase: "idle" as const, packs: [] })),
		checkResearchSkills: vi.fn(async () => undefined),
		updateResearchSkills: vi.fn(async () => undefined),
		checkForUpdates: vi.fn(async () => undefined),
		downloadUpdate: vi.fn(async () => undefined),
		openResourceExternal: vi.fn(async () => undefined),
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
		skills: [bioSkillA, bioSkillB],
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
});

describe("T913 SkillsView — Bot auto-linkage, repo bulk toggle & reset defaults", () => {
	it("lights main bot by default, shows auto-matched analysis tooltip, and toggles whole repo in one batch IPC without copying builtin", async () => {
		const pi = createBridge();
		render(<SkillsView />);

		const rowA = await screen.findByTestId("v2-cap-skill:scanpy-clustering");
		const mainBtn = within(rowA).getByRole("button", { name: /蜜蜂 · 默认全量（主 Bot/ });
		expect(mainBtn.getAttribute("aria-pressed")).toBe("true");
		const analysisBtn = within(rowA).getByRole("button", { name: /分析 · 按领域自动匹配/ });
		expect(analysisBtn.getAttribute("aria-pressed")).toBe("true");

		// Click repo-level bulk toggle for literature bot → single batch updateBotCapabilities call for both skills
		const repoLitBtn = await screen.findByTestId("v2-repo-bot-toggle-repo:gptomics/bioskills-literature");
		fireEvent.click(repoLitBtn);

		await waitFor(() => expect(pi.updateBotCapabilities).toHaveBeenCalledTimes(1));
		expect(pi.updateBotCapabilities).toHaveBeenCalledWith({
			botId: "literature",
			addSkills: ["scanpy-clustering", "deseq2-analysis"],
		});
		expect(pi.copyBuiltinBot).not.toHaveBeenCalled();

		// After bulk update, literature is now lit for both skills and clicking again turns both off in one batch
		await waitFor(() => expect(repoLitBtn.getAttribute("aria-pressed")).toBe("true"));
		fireEvent.click(repoLitBtn);
		await waitFor(() => expect(pi.updateBotCapabilities).toHaveBeenCalledTimes(2));
		expect(pi.updateBotCapabilities).toHaveBeenLastCalledWith({
			botId: "literature",
			removeSkills: ["scanpy-clustering", "deseq2-analysis"],
		});
	});

	it("renders Reset defaults button when a built-in bot has overrides and resets via resetBotCapabilities", async () => {
		const pi = createBridge({ hasOverrides: true });
		render(<SkillsView />);

		const resetBtn = await screen.findByTestId("v2-skills-reset-defaults");
		fireEvent.click(resetBtn);

		await waitFor(() => expect(pi.resetBotCapabilities).toHaveBeenCalledWith({ botId: "analysis" }));
		await waitFor(() => expect(screen.queryByTestId("v2-skills-reset-defaults")).toBeNull());
	});

	it("still reloads bots store when a multi-bot repo bulk toggle fails midway", async () => {
		const pi = createBridge();
		let calls = 0;
		const origUpdate = pi.updateBotCapabilities.getMockImplementation();
		pi.updateBotCapabilities.mockImplementation(async (patch) => {
			calls += 1;
			if (calls === 2) throw new Error("IPC write failed");
			if (!origUpdate) throw new Error("missing mock");
			return origUpdate(patch);
		});

		render(<SkillsView />);
		const menuBtn = await screen.findByTestId("v2-repo-bot-menu-repo:gptomics/bioskills");
		fireEvent.click(menuBtn);
		const allBtn = await screen.findByTestId("v2-repo-bot-all-repo:gptomics/bioskills");
		const listCallsBefore = pi.listBots.mock.calls.length;
		fireEvent.click(allBtn);

		await waitFor(() => expect(pi.updateBotCapabilities).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(pi.listBots.mock.calls.length).toBeGreaterThan(listCallsBefore));
	});
});
