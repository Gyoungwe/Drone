// @vitest-environment jsdom
import type { BotRunRecord } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { type BotRow, useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { useToastsStore } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";

const pi = {
	listBotRuns: vi.fn<() => Promise<{ runs: BotRunRecord[]; total: number; offset: number }>>(),
	listWaits: vi.fn(async () => []),
	listAllSessions: vi.fn<() => Promise<{ sessionId: string; sessionFile: string }[]>>(async () => []),
};

vi.mock("../../api", () => ({ getPi: () => pi }));

import { BotSidePane } from "./BotSidePane";

const ROW: BotRow = {
	key: "builtin:knowledge",
	bot: {
		id: "knowledge",
		name: "知识库助手",
		source: "builtin",
		description: "整理知识库",
		tools: [],
		skills: [],
		extensions: [],
		mcpServers: [],
		memory: "global",
		memoryAccess: { global: "readwrite", project: "readwrite" },
		permission: "ask",
		enabled: true,
		schedule: [],
		playbooks: [],
		overridesBuiltin: false,
	},
} as unknown as BotRow;

const MEMORY = {
	global: [],
	project: [],
	projectAvailable: false,
	loading: false,
	reload: vi.fn(),
};

function renderPane() {
	return render(
		<BotSidePane
			row={ROW}
			cwd="/work/rna"
			soul={{ prompt: "# soul", readOnly: false, save: vi.fn(async () => true) }}
			memory={MEMORY as never}
			docTarget={null}
			onDocTarget={vi.fn()}
			memoryFocus={0}
		/>,
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	useI18nStore.setState({ language: "zh" });
	useToastsStore.setState({ toasts: [] });
	useUiStore.setState({ view: "bots" });
	useBotsStore.setState({ lastRuns: {} });
	useSessionsStore.setState({
		sessions: [],
		switchSession: vi.fn(),
		openFromHistory: vi.fn(async () => undefined),
	});
});

afterEach(() => cleanup());

describe("BotSidePane recent runs interaction", () => {
	it("switches to childSessionId when present in open sessions", async () => {
		const switchSession = vi.fn();
		useSessionsStore.setState({
			sessions: [{ sessionId: "child-1", name: "sub", cwd: "/work/rna" } as never],
			switchSession,
		});
		pi.listBotRuns.mockResolvedValue({
			runs: [
				{
					runId: "run-child",
					botId: "knowledge",
					botName: "知识库助手",
					source: "builtin",
					childSessionId: "child-1",
					projectDir: "/work/rna",
					startedAt: 1_700_000_000_000,
					status: "done",
					task: "整理文献笔记",
				},
			],
			total: 1,
			offset: 0,
		});

		renderPane();
		fireEvent.click(await screen.findByTestId("v2-bot-run-btn-run-child"));

		await waitFor(() => expect(switchSession).toHaveBeenCalledWith("child-1"));
		expect(useUiStore.getState().view).toBe("chat");
	});

	it("falls back to parentSessionId with info toast when child session is unavailable", async () => {
		const switchSession = vi.fn();
		useSessionsStore.setState({
			sessions: [{ sessionId: "parent-1", name: "main", cwd: "/work/rna" } as never],
			switchSession,
		});
		pi.listBotRuns.mockResolvedValue({
			runs: [
				{
					runId: "run-parent",
					botId: "knowledge",
					botName: "知识库助手",
					source: "builtin",
					childSessionId: "missing-child",
					parentSessionId: "parent-1",
					projectDir: "/work/rna",
					startedAt: 1_700_000_000_000,
					status: "done",
					task: "派发归档整理",
				},
			],
			total: 1,
			offset: 0,
		});

		renderPane();
		fireEvent.click(await screen.findByTestId("v2-bot-run-btn-run-parent"));

		await waitFor(() => expect(switchSession).toHaveBeenCalledWith("parent-1"));
		expect(useUiStore.getState().view).toBe("chat");
		expect(useToastsStore.getState().toasts.some((item) => item.severity === "info")).toBe(true);
	});
});

describe("BotSidePane inline run detail fallback", () => {
	it("expands inline run detail card when no session can be opened and collapses on second click", async () => {
		pi.listBotRuns.mockResolvedValue({
			runs: [
				{
					runId: "run-inline",
					botId: "knowledge",
					botName: "知识库助手",
					source: "builtin",
					projectDir: "/work/rna",
					startedAt: 1_700_000_000_000,
					endedAt: 1_700_000_010_000,
					status: "error",
					task: "定时巡检知识库",
					summary: "扫描完成 12 篇",
					error: "连接超时",
				},
			],
			total: 1,
			offset: 0,
		});

		renderPane();
		const btn = await screen.findByTestId("v2-bot-run-btn-run-inline");
		fireEvent.click(btn);

		const detail = await screen.findByTestId("v2-bot-run-detail-run-inline");
		expect(detail.textContent).toContain("定时巡检知识库");
		expect(detail.textContent).toContain("扫描完成 12 篇");
		expect(detail.textContent).toContain("连接超时");
		expect(detail.textContent).toContain("/work/rna");

		fireEvent.click(btn);
		await waitFor(() => expect(screen.queryByTestId("v2-bot-run-detail-run-inline")).toBeNull());
	});
});
