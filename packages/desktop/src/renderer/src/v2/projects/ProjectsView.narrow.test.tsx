// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { MemoryEntries, ProjectAgentsFile, ProjectMeta, SessionMeta } from "@drone/shared";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { setDailyDirForTest } from "../../lib/daily";
import { useProjectsStore } from "../../stores/projects";
import { useUiStore } from "../../stores/ui";
import { ProjectsView } from "./ProjectsView";
import { useProjectSpaceStore } from "./use-project-meta";

const NOW = Date.now();
const sessions: SessionMeta[] = [
	{
		sessionId: "a1",
		sessionFile: "/s/a1.jsonl",
		cwd: "/work/alpha",
		name: "单细胞聚类",
		active: false,
		messageCount: 3,
		createdAt: NOW,
	},
	{
		sessionId: "b1",
		sessionFile: "/s/b1.jsonl",
		cwd: "/work/beta",
		name: "审稿返修",
		active: false,
		messageCount: 2,
		createdAt: NOW - 1000,
	},
];

beforeEach(() => {
	localStorage.clear();
	vi.stubGlobal("pi", {
		listAllSessions: vi.fn(async () => sessions),
		getDailyDir: vi.fn(async () => "/home/.drone/daily"),
		memoryEntries: vi.fn(
			async (): Promise<MemoryEntries> => ({ projectAvailable: false, project: [], global: [] }),
		),
		getProjectTrust: vi.fn(async () => ({ trusted: true, decision: true, protectedResources: true })),
		readProjectAgents: vi.fn(
			async (): Promise<ProjectAgentsFile> => ({ trusted: true, exists: false, tooLarge: false, text: "" }),
		),
		getProjectMeta: vi.fn(async (): Promise<ProjectMeta> => ({})),
		listBots: vi.fn(async () => []),
		listBotRuns: vi.fn(async () => ({ runs: [] })),
	});
	useI18nStore.setState({ language: "zh" });
	setDailyDirForTest("/home/.drone/daily");
	useProjectSpaceStore.setState({ meta: {}, pending: {}, archived: {}, migration: "idle" });
	useProjectsStore.setState({ allSessions: sessions, loaded: true, selectedCwd: "/work/alpha", search: "" });
	useUiStore.getState().setView("projects");
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("V2 项目空间：窄容器紧凑课题切换器 (UX-002 / UX-019)", () => {
	it("顶部紧凑课题切换器支持切换课题与新建项目，根节点不依赖 JS 双轨类名", async () => {
		Object.defineProperty(window, "innerWidth", { value: 960, configurable: true, writable: true });
		render(<ProjectsView />);
		const root = screen.getByTestId("v2-projects");
		expect(root.className).toBe("v2-bot-view v2-proj");
		expect(root.dataset.railMode).toBeUndefined();

		const switcher = screen.getByTestId("v2-proj-switcher");
		fireEvent.change(within(switcher).getByRole("combobox"), { target: { value: "/work/beta" } });
		expect(useProjectsStore.getState().selectedCwd).toBe("/work/beta");

		fireEvent.click(screen.getByTestId("v2-proj-switcher-create"));
		expect(await screen.findByTestId("v2-proj-create")).toBeTruthy();
	});

	it("projects.css 仅由具名 @container v2-proj (max-width: 780px) 单轨控制显隐，无 is-compact-rail 或 window.resize 双轨", () => {
		const css = readFileSync(resolve(__dirname, "projects.css"), "utf8");
		const tsx = readFileSync(resolve(__dirname, "ProjectsView.tsx"), "utf8");

		expect(css).toContain("container-name: v2-proj;");
		expect(css).toMatch(
			/@container v2-proj \(max-width: 780px\)[\s\S]*?\.v2-proj > \.v2-rail-resizable\s*\{\s*display: none;\s*\}[\s\S]*?\.v2-proj-switcher\s*\{\s*display: flex;\s*\}/u,
		);
		expect(css).not.toContain("is-compact-rail");
		expect(tsx).not.toContain("is-compact-rail");
		expect(tsx).not.toContain("data-rail-mode");
		expect(tsx).not.toContain('addEventListener("resize"');
	});
});
