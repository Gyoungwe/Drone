// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bot, botsBridge } from "../../components/bots/fixtures/bot-fixtures";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useConfirmStore } from "../confirm-store";
import { BotSettingsView } from "./BotSettingsView";

vi.stubGlobal("React", React);

const schedule = [
	{ name: "晨报", task: "整理昨天的结果", frequency: "daily" as const, time: "08:00", enabled: true },
];

function setup() {
	const bridge = botsBridge([
		bot("main", { name: "蜜蜂", main: true, avatar: "bee" }),
		bot("analysis", { name: "独角仙", avatar: "beetle", tools: ["read", "bash"], schedule }),
		bot("mine-0123456789ab", { name: "基金助手", source: "user", approval: "approved", avatar: "ant" }),
	]);
	vi.stubGlobal("pi", { ...bridge, fileAction: vi.fn(async () => null) });
	return bridge;
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null, models: [] });
	useSettingsStore.setState({ modelPrefs: null });
	useBotsStore.setState(useBotsStore.getInitialState());
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

const openBot = async (name: string) => {
	fireEvent.click(await screen.findByRole("button", { name: new RegExp(name) }));
	return within(await screen.findByTestId("v2-bot-detail"));
};

describe("V2 bot settings", () => {
	it("lists built-in and custom bots with the insect avatars and opens the main bot first", async () => {
		setup();
		render(<BotSettingsView />);
		const detail = within(await screen.findByTestId("v2-bot-detail"));
		expect(await detail.findByText("蜜蜂")).toBeTruthy();
		expect(screen.getByText("内置助手", { selector: ".v2-bot-group-label span" })).toBeTruthy();
		expect(screen.getByText("自定义助手", { selector: ".v2-bot-group-label span" })).toBeTruthy();
		// 主助手不能停用
		expect(
			detail.getByRole("switch").hasAttribute("disabled") ||
				detail.getByRole("switch").getAttribute("aria-disabled") === "true",
		).toBe(true);
	});

	it("editing a built-in bot copies it to the user's version first and keeps its schedule", async () => {
		const bridge = setup();
		render(<BotSettingsView />);
		const detail = await openBot("独角仙");
		await detail.findByText("独角仙", { selector: ".v2-bot-name" });
		fireEvent.click(detail.getAllByRole("button", { name: "只读" })[0] as HTMLElement);
		await waitFor(() => expect(bridge.saveBot).toHaveBeenCalled());
		expect(bridge.copyBuiltinBot).toHaveBeenCalledWith("analysis");
		expect(bridge.saveBot.mock.calls[0]?.[0]).toMatchObject({
			id: "analysis",
			memoryAccess: { global: "read", project: "readwrite" },
			schedule,
		});
	});

	it("disables a bot, sets allow-all with its warning, and removes a built-in tool after unfolding the quiet tools row", async () => {
		const bridge = setup();
		render(<BotSettingsView />);
		const detail = await openBot("基金助手");
		await detail.findByText("基金助手", { selector: ".v2-bot-name" });
		fireEvent.click(detail.getByRole("switch"));
		await waitFor(() => expect(bridge.saveBot.mock.calls.at(-1)?.[0]).toMatchObject({ enabled: false }));

		fireEvent.click(detail.getByRole("button", { name: "完全放行" }));
		await waitFor(() => expect(bridge.saveBot.mock.calls.at(-1)?.[0]).toMatchObject({ permission: "full" }));
		expect(await detail.findByText(/设为完全放行/)).toBeTruthy();

		expect(detail.queryAllByRole("button", { name: "移除" })).toHaveLength(0);
		fireEvent.click(detail.getByRole("button", { name: /内置工具/ }));
		fireEvent.click(detail.getAllByRole("button", { name: "移除" })[0] as HTMLElement);
		await waitFor(() => expect(bridge.saveBot.mock.calls.at(-1)?.[0]?.tools).toEqual(["grep"]));
	});

	it("creates a custom bot with a soul.md draft", async () => {
		const bridge = setup();
		render(<BotSettingsView />);
		fireEvent.click(await screen.findByRole("button", { name: /新建/ }));
		fireEvent.change(screen.getByLabelText("助手名称"), { target: { value: "免疫荧光助手" } });
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "创建并编辑 soul.md" }));
		});
		await waitFor(() => expect(bridge.saveBot).toHaveBeenCalled());
		const draft = bridge.saveBot.mock.calls[0]?.[0];
		expect(draft).toMatchObject({ name: "免疫荧光助手", avatar: "bee" });
		expect(draft?.prompt).toContain("# soul.md — 免疫荧光助手");
		expect(draft).not.toHaveProperty("id");
	});
});

const SAMPLE_RUNS = [
	{
		runId: "r-err",
		botId: "analysis",
		botName: "独角仙",
		source: "builtin" as const,
		projectDir: "/work/rna",
		startedAt: 1_700_000_000_000,
		status: "error" as const,
		error: "Rscript exit code 1",
	},
	{
		runId: "r-ok",
		botId: "analysis",
		botName: "独角仙",
		source: "builtin" as const,
		projectDir: "/work/rna",
		startedAt: 1_699_999_000_000,
		status: "done" as const,
	},
];

describe("V2 bot settings side pane", () => {
	it("renders failed/completed runs, schedules and memory summary on wide viewports and collapses", async () => {
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
		const bridge = setup();
		vi.stubGlobal("pi", {
			...bridge,
			fileAction: vi.fn(async () => null),
			listBotRuns: vi.fn(async ({ botId }: { botId: string }) =>
				botId === "analysis" ? { runs: SAMPLE_RUNS, total: 2, offset: 0 } : { runs: [], total: 0, offset: 0 },
			),
			listWaits: vi.fn(async () => []),
			memoryEntries: vi.fn(async () => ({
				global: [
					{
						ref: { layer: "global" as const, kind: "file" as const, file: "pdf.md" },
						layer: "global" as const,
						title: "优先输出 PDF 图表",
						updatedAt: 1,
					},
				],
				project: [],
				projectAvailable: false,
			})),
		});
		render(<BotSettingsView />);
		await openBot("独角仙");
		const side = await screen.findByTestId("v2-bot-side-pane");
		expect(await within(side).findByText("失败")).toBeTruthy();
		expect(within(side).getByText("已完成")).toBeTruthy();
		expect(within(side).getByText("Rscript exit code 1")).toBeTruthy();
		expect(within(side).getByText("晨报")).toBeTruthy();
		expect(await within(side).findByText("优先输出 PDF 图表")).toBeTruthy();

		fireEvent.click(screen.getByTestId("v2-side-toggle"));
		expect(screen.queryByTestId("v2-bot-side-pane")).toBeNull();
	});
});

const SAMPLE_MEM_ENTRY = {
	ref: { layer: "global" as const, kind: "file" as const, file: "pdf.md" },
	layer: "global" as const,
	kind: "file" as const,
	title: "优先输出 PDF 图表",
	description: "",
	body: "导出高分辨率矢量 PDF",
	type: "project" as const,
	author: "user",
	authorKind: "user" as const,
	claim: "fact" as const,
	legacy: false,
	reviewAs: "fact" as const,
	externallyModified: false,
	userEdited: false,
};

function setupSideMemoryHost() {
	Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
	useConfirmStore.setState({ pending: null });
	const bridge = setup();
	const memoryCreate = vi.fn(async () => ({
		ref: { layer: "global" as const, kind: "file" as const, file: "new.md" },
	}));
	const memoryEdit = vi.fn(async () => ({ revisionId: 2 }));
	const memoryDelete = vi.fn(async () => ({ removed: true }));
	vi.stubGlobal("pi", {
		...bridge,
		fileAction: vi.fn(async () => null),
		listBotRuns: vi.fn(async () => ({ runs: [], total: 0, offset: 0 })),
		listWaits: vi.fn(async () => []),
		memoryEntries: vi.fn(async () => ({ global: [SAMPLE_MEM_ENTRY], project: [], projectAvailable: false })),
		memoryCreate,
		memoryEdit,
		memoryDelete,
	});
	return { memoryCreate, memoryEdit, memoryDelete };
}

describe("V2 bot settings side pane — memory editing", () => {
	it("allows creating, editing and deleting memory entries directly from the bot side pane", async () => {
		const { memoryCreate, memoryEdit, memoryDelete } = setupSideMemoryHost();
		render(<BotSettingsView />);
		const memSec = within(await screen.findByTestId("v2-bot-side-pane")).getByTestId("v2-bot-side-memory");
		expect(await within(memSec).findByText("优先输出 PDF 图表")).toBeTruthy();

		fireEvent.click(within(memSec).getByRole("button", { name: "编辑" }));
		fireEvent.change(await screen.findByDisplayValue("优先输出 PDF 图表"), {
			target: { value: "优先输出矢量 PDF 图表" },
		});
		fireEvent.click(screen.getByRole("button", { name: "保存" }));
		await waitFor(() =>
			expect(memoryEdit).toHaveBeenCalledWith(
				null,
				{ layer: "global", kind: "file", file: "pdf.md" },
				expect.objectContaining({ title: "优先输出矢量 PDF 图表" }),
			),
		);

		fireEvent.click(within(memSec).getByRole("button", { name: "+ 新建" }));
		fireEvent.change(await screen.findByLabelText("标题"), { target: { value: "绘图字体规范" } });
		fireEvent.click(screen.getByRole("button", { name: "保存" }));
		await waitFor(() =>
			expect(memoryCreate).toHaveBeenCalledWith(
				null,
				expect.objectContaining({ title: "绘图字体规范", layer: "global" }),
			),
		);

		fireEvent.click(within(memSec).getByRole("button", { name: "删除" }));
		await waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
		useConfirmStore.getState().settle(true);
		await waitFor(() =>
			expect(memoryDelete).toHaveBeenCalledWith(null, { layer: "global", kind: "file", file: "pdf.md" }),
		);
	});
});
