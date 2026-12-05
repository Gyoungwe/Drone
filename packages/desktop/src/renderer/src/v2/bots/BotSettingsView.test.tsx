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

vi.mock("markstream-react", () => ({
	default: ({ content }: { content: string }) => <div data-testid="mock-md">{content}</div>,
}));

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

		fireEvent.click(await screen.findByTestId("v2-side-toggle"));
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
	return { bridge, memoryCreate, memoryEdit, memoryDelete };
}

describe("V2 bot settings — soul.md and memory open in the side doc pane", () => {
	it("clicking soul.md opens directly in edit mode with live line/char counts and saves (built-in copies first)", async () => {
		const { bridge } = setupSideMemoryHost();
		render(<BotSettingsView />);
		const detail = await openBot("独角仙");
		await detail.findByText("独角仙", { selector: ".v2-bot-name" });
		expect(detail.queryByRole("textbox", { name: "编辑 soul.md 角色指令" })).toBeNull();
		fireEvent.click(within(detail.getByTestId("v2-bot-soul-row")).getByRole("button", { name: "soul.md" }));
		const doc = await screen.findByTestId("v2-bot-side-doc");
		const editor = within(doc).getByRole("textbox", { name: "编辑 soul.md 角色指令" });
		expect((editor as HTMLTextAreaElement).value).toBe("独角仙 的岗位说明");
		expect(within(doc).getByTestId("v2-bot-doc-counts").textContent).toBe("1 行 · 9 字");
		const save = within(doc).getByTestId("v2-bot-doc-save");
		expect(save.hasAttribute("disabled")).toBe(true);
		fireEvent.change(editor, { target: { value: "# 新的岗位说明\n第二行" } });
		expect(within(doc).getByTestId("v2-bot-doc-counts").textContent).toBe("2 行 · 12 字");
		fireEvent.click(within(doc).getByRole("button", { name: "预览" }));
		expect(within(doc).getByTestId("mock-md").textContent).toBe("# 新的岗位说明\n第二行");
		fireEvent.click(save);
		await waitFor(() => expect(bridge.saveBot).toHaveBeenCalled());
		expect(bridge.copyBuiltinBot).toHaveBeenCalledWith("analysis");
		expect(bridge.saveBot.mock.calls.at(-1)?.[0]).toMatchObject({
			id: "analysis",
			prompt: "# 新的岗位说明\n第二行",
		});
		await waitFor(() =>
			expect(within(doc).getByTestId("mock-md").textContent).toBe("# 新的岗位说明\n第二行"),
		);
		fireEvent.click(within(doc).getByRole("button", { name: "← 返回" }));
		expect(await screen.findByTestId("v2-bot-side-pane")).toBeTruthy();
	});
});

describe("V2 bot settings — memory entries in the side doc pane", () => {
	it("shows .md hyperlinks in middle and side columns, opens directly in edit mode with live counts, and deletes", async () => {
		const { memoryEdit, memoryDelete } = setupSideMemoryHost();
		render(<BotSettingsView />);
		const detail = within(await screen.findByTestId("v2-bot-detail"));
		const midFiles = await detail.findByTestId("v2-bot-memory-files");
		expect(await within(midFiles).findByRole("button", { name: "pdf.md" })).toBeTruthy();

		const memSec = within(await screen.findByTestId("v2-bot-side-pane")).getByTestId("v2-bot-side-memory");
		expect(within(memSec).getByText("全局记忆 · 1 条")).toBeTruthy();
		fireEvent.click(await within(memSec).findByRole("button", { name: "pdf.md" }));
		const doc = within(await screen.findByTestId("v2-bot-side-doc"));
		expect(doc.getByText("pdf.md")).toBeTruthy();
		expect(doc.getByTestId("v2-bot-doc-counts").textContent).toBe("1 行 · 12 字");
		fireEvent.change(doc.getByLabelText("标题"), { target: { value: "优先输出矢量 PDF 图表" } });
		fireEvent.change(doc.getByLabelText("正文（Markdown）"), { target: { value: "第一行\n第二行内容" } });
		expect(doc.getByTestId("v2-bot-doc-counts").textContent).toBe("2 行 · 9 字");
		fireEvent.click(doc.getByTestId("v2-bot-doc-save"));
		await waitFor(() =>
			expect(memoryEdit).toHaveBeenCalledWith(
				null,
				{ layer: "global", kind: "file", file: "pdf.md" },
				expect.objectContaining({ title: "优先输出矢量 PDF 图表", body: "第一行\n第二行内容" }),
			),
		);
		await waitFor(() => expect(doc.getByTestId("mock-md")).toBeTruthy());
		expect(screen.queryByRole("dialog")).toBeNull();

		fireEvent.click(doc.getByRole("button", { name: "删除" }));
		await waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
		useConfirmStore.getState().settle(true);
		await waitFor(() =>
			expect(memoryDelete).toHaveBeenCalledWith(null, { layer: "global", kind: "file", file: "pdf.md" }),
		);
	});

	it("clicking a memory .md hyperlink in the middle column expands the side pane directly into edit mode", async () => {
		setupSideMemoryHost();
		render(<BotSettingsView />);
		fireEvent.click(await screen.findByTestId("v2-side-toggle"));
		expect(screen.queryByTestId("v2-bot-side-pane")).toBeNull();
		const detail = within(await screen.findByTestId("v2-bot-detail"));
		const midFiles = await detail.findByTestId("v2-bot-memory-files");
		fireEvent.click(await within(midFiles).findByRole("button", { name: "pdf.md" }));
		const doc = within(await screen.findByTestId("v2-bot-side-doc"));
		expect(doc.getByLabelText("正文（Markdown）")).toBeTruthy();
		expect(doc.getByTestId("v2-bot-doc-counts").textContent).toBe("1 行 · 12 字");
	});
});

describe("V2 bot settings — create memory and middle column link", () => {
	it("creates a memory entry from the side pane with live counts and shows it rendered after saving", async () => {
		const { memoryCreate } = setupSideMemoryHost();
		render(<BotSettingsView />);
		const side = within(await screen.findByTestId("v2-bot-side-pane"));
		await side.findByRole("button", { name: "pdf.md" });
		fireEvent.click(side.getByRole("button", { name: "+ 新建" }));
		const doc = within(await screen.findByTestId("v2-bot-side-doc"));
		expect(doc.getByTestId("v2-bot-doc-counts").textContent).toBe("0 行 · 0 字");
		fireEvent.change(doc.getByLabelText("标题"), { target: { value: "绘图字体规范" } });
		fireEvent.change(doc.getByLabelText("正文（Markdown）"), { target: { value: "- 一律无衬线" } });
		expect(doc.getByTestId("v2-bot-doc-counts").textContent).toBe("1 行 · 7 字");
		fireEvent.click(doc.getByTestId("v2-bot-doc-save"));
		await waitFor(() =>
			expect(memoryCreate).toHaveBeenCalledWith(
				null,
				expect.objectContaining({ title: "绘图字体规范", layer: "global", body: "- 一律无衬线" }),
			),
		);
		await waitFor(() =>
			expect(within(screen.getByTestId("v2-bot-side-doc")).getByTestId("mock-md").textContent).toBe(
				"- 一律无衬线",
			),
		);
	});

	it("the memory link in the middle column opens the side pane", async () => {
		setupSideMemoryHost();
		render(<BotSettingsView />);
		fireEvent.click(await screen.findByTestId("v2-side-toggle"));
		expect(screen.queryByTestId("v2-bot-side-pane")).toBeNull();
		const detail = within(await screen.findByTestId("v2-bot-detail"));
		fireEvent.click(await detail.findByRole("button", { name: "管理与查看记忆条目 ↗" }));
		expect(await screen.findByTestId("v2-bot-side-memory")).toBeTruthy();
	});
});
