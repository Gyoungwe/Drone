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

const DAY = 86_400_000;
const HISTORY = [
	{
		role: "user",
		text: "比较肿瘤与正常组织的差异基因\n附加说明",
		thinking: "",
		tools: [],
		images: [],
		timestamp: 1,
	},
	{
		role: "assistant",
		text: "完成",
		thinking: "",
		images: [],
		timestamp: 2,
		tools: [
			{
				id: "t1",
				name: "deliver_files",
				args: JSON.stringify({ files: [{ path: "/work/rna-seq/out/volcano.pdf", title: "火山图" }] }),
				output: "ok",
				isError: false,
			},
		],
	},
	{ role: "user", text: "做 GO 富集", thinking: "", tools: [], images: [], timestamp: 3 },
];

function withOutlineSessions() {
	const now = Date.now();
	useProjectsStore.setState({
		allSessions: [
			{
				sessionId: "s1",
				sessionFile: "/tmp/s1.jsonl",
				cwd: "/work/rna-seq",
				name: "RNA 差异分析",
				active: false,
				createdAt: now,
				modifiedAt: now,
				messageCount: 4,
			},
			{
				sessionId: "s2",
				sessionFile: "/tmp/s2.jsonl",
				cwd: "/work/rna-seq",
				name: "早期探索",
				active: false,
				createdAt: now - 30 * DAY,
				messageCount: 9,
			},
		],
		openSession: vi.fn(async () => undefined),
	});
	const getSessionMessages = vi.fn(async (id: string) => {
		if (id === "s1") return HISTORY;
		throw new Error("Session not open");
	});
	vi.stubGlobal("pi", { ...window.pi, getSessionMessages });
	return getSessionMessages;
}

describe("V2 ProjectsView session outline (T805c)", () => {
	it("groups sessions by time with counts and filters to one bucket", async () => {
		withOutlineSessions();
		render(<ProjectsView />);
		const nav = await screen.findByTestId("v2-proj-toc-nav");
		expect(within(nav).getByRole("button", { name: /今天\s*1/ })).toBeTruthy();
		expect(within(nav).getByRole("button", { name: /更早\s*1/ })).toBeTruthy();
		fireEvent.click(within(nav).getByRole("button", { name: /更早/ }));
		const rows = within(screen.getByTestId("v2-proj-sessions")).getAllByTestId("v2-proj-session");
		expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("早期探索")]);
	});

	it("expands a session's turn outline inline, caches it, and enters the session from an item", async () => {
		const getSessionMessages = withOutlineSessions();
		render(<ProjectsView />);
		const list = await screen.findByTestId("v2-proj-sessions");
		const row = within(list)
			.getAllByTestId("v2-proj-session")
			.find((r) => r.textContent?.includes("RNA 差异分析")) as HTMLElement;
		fireEvent.click(within(row).getByTestId("v2-proj-session-toc-btn"));
		expect(await within(list).findByText("#1 比较肿瘤与正常组织的差异基因")).toBeTruthy();
		const toc = within(list).getByTestId("v2-proj-session-toc");
		expect(within(toc).getByText("#2 做 GO 富集")).toBeTruthy();
		expect(within(toc).getByText("火山图")).toBeTruthy();
		fireEvent.click(within(toc).getByText("#2 做 GO 富集"));
		expect(useProjectsStore.getState().openSession).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: "s1" }),
		);

		const side = within(await screen.findByTestId("v2-project-side-toc"));
		expect(side.getByText("4 条")).toBeTruthy();
		fireEvent.click(side.getAllByTestId("v2-proj-session-toc-btn")[0] as HTMLElement);
		expect(await side.findByText("#1 比较肿瘤与正常组织的差异基因")).toBeTruthy();
		expect(getSessionMessages).toHaveBeenCalledTimes(1);

		fireEvent.click(side.getAllByTestId("v2-proj-session-toc-btn")[1] as HTMLElement);
		expect(await side.findByText("这个会话还没载入，进入会话后即可查看目录")).toBeTruthy();
	});
});

describe("V2 ProjectsView session outline from session files (T805c)", () => {
	it("reads an unopened history session's outline from its .jsonl file via previewFile", async () => {
		withOutlineSessions();
		const jsonl = [
			JSON.stringify({ type: "session", id: "s2" }),
			JSON.stringify({ type: "message", message: { role: "user", content: "先看数据分布\n细节" } }),
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "好" },
						{
							type: "toolCall",
							id: "c1",
							name: "deliver_files",
							arguments: { files: [{ path: "/work/rna-seq/out/qc.html", title: "QC 报告" }] },
						},
					],
				},
			}),
			JSON.stringify({
				type: "message",
				message: { role: "user", content: [{ type: "text", text: "再画箱线图" }] },
			}),
			"{broken",
		].join("\n");
		const previewFile = vi.fn(async () => ({ kind: "text", path: "/tmp/s2.jsonl", text: jsonl }));
		vi.stubGlobal("pi", { ...window.pi, previewFile });
		render(<ProjectsView />);
		const side = within(await screen.findByTestId("v2-project-side-toc"));
		fireEvent.click(side.getAllByTestId("v2-proj-session-toc-btn")[1] as HTMLElement);
		expect(await side.findByText("#1 先看数据分布")).toBeTruthy();
		expect(side.getByText("#2 再画箱线图")).toBeTruthy();
		expect(side.getByText("QC 报告")).toBeTruthy();
		expect(previewFile).toHaveBeenCalledWith("/tmp/s2.jsonl", "/work/rna-seq", false);
	});
});
