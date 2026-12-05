// @vitest-environment jsdom
import { emptyTranscript, type ItemRecord, type VaultOverviewView } from "@drone/shared";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useComputeStore } from "../../stores/compute";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { ProjectsView } from "./ProjectsView";
import { useProjectsLoad } from "./use-projects-view";

vi.stubGlobal("React", React);

const ITEM: ItemRecord = {
	id: "item-1",
	projectId: "/work/rna-seq",
	title: "完成差异基因富集复核",
	doneMeans: "输出火山图与通路表",
	status: "needs_you",
	asks: [],
	comments: [],
	linkedSessions: ["s1"],
	linkedRuns: [],
	linkedHandoffs: [],
	linkedArtifacts: [],
	version: 1,
	createdAt: "2026-12-01T00:00:00Z",
	updatedAt: "2026-12-05T00:00:00Z",
};

const VAULT: VaultOverviewView = {
	state: "bound",
	binding: { vaultId: "v1", revision: 2, label: "Lab-Vault" },
	project: "/work/rna-seq",
	index: { coverage: "full", noteCount: 42 },
	recentNotes: [],
};

beforeEach(() => {
	Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ sessions: [], activeSessionId: null, cwd: "/work/rna-seq" });
	useProjectsStore.setState({
		allSessions: [
			{
				sessionId: "s1",
				sessionFile: "/tmp/s1.jsonl",
				cwd: "/work/rna-seq",
				name: "RNA 差异分析",
				active: false,
				createdAt: 1,
				messageCount: 4,
			},
		],
		selectedCwd: "/work/rna-seq",
		loaded: true,
	});
	useProjectsLoad.setState({ error: null });
	useBotsStore.setState(useBotsStore.getInitialState());
	useComputeStore.setState({
		hosts: [
			{
				id: "local",
				alias: "local",
				kind: "local",
				displayName: "Local",
				authState: "ready",
				managed: true,
				health: { status: "healthy" },
				capabilities: [],
				createdAt: "2026-12-01T00:00:00Z",
				updatedAt: "2026-12-05T00:00:00Z",
			},
		],
	});
	useTranscriptStore.setState({
		bySession: {
			s1: {
				...emptyTranscript(),
				pendingPermissions: [],
			},
		},
	});
	vi.stubGlobal("pi", {
		listAllSessions: vi.fn(async () => useProjectsStore.getState().allSessions),
		listBots: vi.fn(async () => []),
		listBotRuns: vi.fn(async () => ({ runs: [], total: 0, offset: 0 })),
		memoryEntries: vi.fn(async () => ({ global: [], project: [], projectAvailable: false })),
		getProjectTrust: vi.fn(async () => ({ trusted: true })),
		getProjectMeta: vi.fn(async () => ({ defaultHost: "local" })),
		readProjectAgents: vi.fn(async () => ({ trusted: true, exists: false, tooLarge: false, text: "" })),
		listItems: vi.fn(async () => [ITEM]),
		knowledgeRead: vi.fn(async () => VAULT),
		fileAction: vi.fn(async () => null),
	});
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("V2 ProjectsView side pane", () => {
	it("shows open items, compute/Vault summary on wide viewports and can collapse", async () => {
		render(<ProjectsView />);
		const pane = await screen.findByTestId("v2-project-side-pane");
		expect(await within(pane).findByText("完成差异基因富集复核")).toBeTruthy();
		expect(within(pane).getByText("等你定")).toBeTruthy();
		expect(await within(pane).findByText("Lab-Vault（42 篇）")).toBeTruthy();
		expect(within(pane).getByText("本机")).toBeTruthy();

		fireEvent.click(screen.getByTestId("v2-side-toggle"));
		expect(screen.queryByTestId("v2-project-side-pane")).toBeNull();
	});
});
