// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bot, botsBridge } from "../../components/bots/fixtures/bot-fixtures";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useConfirmStore } from "../confirm-store";
import { BotSettingsView } from "./BotSettingsView";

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
		// 主助手始终启用：渲染无框 StatusChip 而非禁用灰态 Switch
		expect(detail.getByText("始终启用")).toBeTruthy();
		expect(detail.queryByRole("switch")).toBeNull();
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
		const toolsSummary = detail.getByText(/内置工具/);
		fireEvent.click(toolsSummary);
		const toolsFold = toolsSummary.closest("details");
		if (toolsFold) {
			toolsFold.open = true;
			fireEvent(toolsFold, new Event("toggle"));
		}
		fireEvent.click(detail.getAllByRole("button", { name: "移除" })[0] as HTMLElement);
		await waitFor(() => expect(bridge.saveBot.mock.calls.at(-1)?.[0]?.tools).toEqual(["grep"]));
	});

	it("creates a custom bot with a SOUL.md draft", async () => {
		const bridge = setup();
		render(<BotSettingsView />);
		fireEvent.click(await screen.findByRole("button", { name: /新建/ }));
		fireEvent.change(screen.getByLabelText("助手名称"), { target: { value: "免疫荧光助手" } });
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "创建并编辑 SOUL.md" }));
		});
		await waitFor(() => expect(bridge.saveBot).toHaveBeenCalled());
		const draft = bridge.saveBot.mock.calls[0]?.[0];
		expect(draft).toMatchObject({ name: "免疫荧光助手", avatar: "bee" });
		expect(draft?.prompt).toContain("# SOUL.md — 免疫荧光助手");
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
		task: "执行 DESeq2 差异表达脚本",
		error: "Rscript exit code 1",
	},
	{
		runId: "r-ok",
		botId: "analysis",
		botName: "独角仙",
		source: "builtin" as const,
		childSessionId: "sess-run-ok",
		projectDir: "/work/rna",
		startedAt: 1_699_999_000_000,
		status: "done" as const,
		task: "核对样本批次效应与 PCA 聚类",
		summary: "未见明显批次偏移，已输出图 S1。",
	},
];

describe("V2 bot settings side pane", () => {
	it("renders run task titles, summaries, schedules and memory summary on wide viewports and jumps to run session", async () => {
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
		const bridge = setup();
		const switchSession = vi.fn();
		useSessionsStore.setState({
			sessions: [
				{
					sessionId: "sess-run-ok",
					cwd: "/work/rna",
					model: null,
					thinkingLevel: "medium",
					active: false,
					messageCount: 2,
					createdAt: 1,
					modifiedAt: 2,
				},
			],
			switchSession,
		});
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
		expect(await within(side).findByText("执行 DESeq2 差异表达脚本")).toBeTruthy();
		expect(within(side).getByText("核对样本批次效应与 PCA 聚类")).toBeTruthy();
		expect(within(side).getByText("未见明显批次偏移，已输出图 S1。")).toBeTruthy();
		expect(within(side).getByText("失败")).toBeTruthy();
		expect(within(side).getByText("已完成")).toBeTruthy();
		expect(within(side).getByText("Rscript exit code 1")).toBeTruthy();
		expect(within(side).getByText("晨报")).toBeTruthy();
		expect(await within(side).findByRole("button", { name: "SOUL.md" })).toBeTruthy();
		expect(await within(side).findByRole("button", { name: "MEMORY.md（全局）" })).toBeTruthy();
		expect(await within(side).findByRole("button", { name: "MEMORY.md（项目）" })).toBeTruthy();
		expect(within(side).getByTestId("v2-bot-side-memory-global").textContent).toContain("1 条");
		expect(within(side).getByTestId("v2-bot-side-memory-project").textContent).toContain(
			"日常空间（未选项目）",
		);

		fireEvent.click(within(side).getByRole("button", { name: /核对样本批次效应与 PCA 聚类/ }));
		expect(switchSession).toHaveBeenCalledWith("sess-run-ok");
		expect(useUiStore.getState().view).toBe("chat");

		fireEvent.click(await screen.findByTestId("v2-side-toggle"));
		expect(screen.queryByTestId("v2-bot-side-pane")).toBeNull();
	});
});

describe("V2 bot settings side pane — responsive collapse", () => {
	it("collapses side pane automatically on non-fullscreen viewports and compacts rail when opening a doc", async () => {
		Object.defineProperty(window, "innerWidth", { value: 1040, configurable: true });
		setupSideMemoryHost();
		Object.defineProperty(window, "innerWidth", { value: 1040, configurable: true });
		render(<BotSettingsView />);
		const detail = within(await screen.findByTestId("v2-bot-detail"));
		expect(screen.queryByTestId("v2-bot-side-pane")).toBeNull();

		fireEvent.click(within(detail.getByTestId("v2-bot-soul-row")).getByRole("button", { name: "SOUL.md" }));
		expect(await screen.findByTestId("v2-bot-side-doc")).toBeTruthy();
		expect(screen.getByTestId("v2-bot-settings").getAttribute("data-compact-rail")).toBe("true");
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

describe("V2 bot settings — SOUL.md and memory open in the side doc pane", () => {
	it("clicking SOUL.md opens in preview mode first, switches to edit mode, and saves (built-in copies first)", async () => {
		const { bridge } = setupSideMemoryHost();
		render(<BotSettingsView />);
		const detail = await openBot("独角仙");
		await detail.findByText("独角仙", { selector: ".v2-bot-name" });
		expect(detail.queryByRole("textbox", { name: "编辑 SOUL.md 角色指令" })).toBeNull();
		fireEvent.click(within(detail.getByTestId("v2-bot-soul-row")).getByRole("button", { name: "SOUL.md" }));
		const doc = await screen.findByTestId("v2-bot-side-doc");
		expect(within(doc).getByText("SOUL.md")).toBeTruthy();
		expect(within(doc).getByTestId("mock-md").textContent).toBe("独角仙 的岗位说明");
		expect(within(doc).getByTestId("v2-bot-doc-counts").textContent).toBe("1 行 · 9 字");
		const save = within(doc).getByTestId("v2-bot-doc-save");
		expect(save.hasAttribute("disabled")).toBe(true);
		fireEvent.click(within(doc).getByRole("button", { name: "编辑" }));
		const editor = within(doc).getByRole("textbox", { name: "编辑 SOUL.md 角色指令" });
		expect((editor as HTMLTextAreaElement).value).toBe("独角仙 的岗位说明");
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

const EDITED_UNIFIED_DOC = [
	"# 全局记忆",
	"",
	"## 优先输出 PDF 图表",
	"第一行",
	"第二行内容",
	"",
	"## 绘图字体规范",
	"- 一律无衬线",
].join("\n");

describe("V2 bot settings — scoped MEMORY.md in middle and side doc pane", () => {
	it("opens global MEMORY.md in clean preview mode, switches to edit mode, and syncs edits/creates without touching project memory", async () => {
		const { memoryEdit, memoryCreate } = setupSideMemoryHost();
		render(<BotSettingsView />);
		const detail = within(await screen.findByTestId("v2-bot-detail"));
		const midCard = await detail.findByTestId("v2-bot-memory-card");
		expect(await within(midCard).findByRole("button", { name: "MEMORY.md（全局）" })).toBeTruthy();
		expect(await within(midCard).findByRole("button", { name: "MEMORY.md（项目）" })).toBeTruthy();
		expect(within(midCard).queryByRole("button", { name: "pdf.md" })).toBeNull();

		const memSec = within(await screen.findByTestId("v2-bot-side-pane")).getByTestId("v2-bot-side-memory");
		expect(within(memSec).getByTestId("v2-bot-side-memory-global").textContent).toContain("1 条");
		fireEvent.click(await within(memSec).findByRole("button", { name: "MEMORY.md（全局）" }));
		const doc = within(await screen.findByTestId("v2-bot-side-doc"));
		expect(doc.getByText("MEMORY.md（全局）")).toBeTruthy();
		expect(doc.getByTestId("mock-md").textContent).toContain("## 优先输出 PDF 图表");
		expect(doc.getByTestId("mock-md").textContent).not.toContain("<!-- ref:");

		fireEvent.click(doc.getByRole("button", { name: "编辑" }));
		const editor = doc.getByRole("textbox", { name: "编辑 MEMORY.md 长期记忆" }) as HTMLTextAreaElement;
		expect(editor.value).toContain("## 优先输出 PDF 图表");
		expect(editor.value).not.toContain("<!-- ref:");
		expect(doc.getByTestId("v2-bot-doc-counts").textContent).toBe(
			`${editor.value.split("\n").length} 行 · ${editor.value.length} 字`,
		);

		fireEvent.change(editor, { target: { value: EDITED_UNIFIED_DOC } });
		expect(doc.getByTestId("v2-bot-doc-counts").textContent).toBe(
			`${EDITED_UNIFIED_DOC.split("\n").length} 行 · ${EDITED_UNIFIED_DOC.length} 字`,
		);
		fireEvent.click(doc.getByTestId("v2-bot-doc-save"));
		await waitFor(() =>
			expect(memoryEdit).toHaveBeenCalledWith(
				null,
				{ layer: "global", kind: "file", file: "pdf.md" },
				expect.objectContaining({
					title: "优先输出 PDF 图表",
					body: "第一行\n第二行内容",
					claim: "fact",
				}),
			),
		);
		await waitFor(() =>
			expect(memoryCreate).toHaveBeenCalledWith(
				null,
				expect.objectContaining({ title: "绘图字体规范", layer: "global", body: "- 一律无衬线" }),
			),
		);
		await waitFor(() => expect(doc.getByTestId("mock-md")).toBeTruthy());
	});
});

describe("V2 bot settings — scoped MEMORY.md middle card, delete confirmation & tool grouping", () => {
	it("clicking MEMORY.md（全局） in the middle column expands the side pane, switches to edit, and confirms deletions", async () => {
		const { memoryDelete } = setupSideMemoryHost();
		render(<BotSettingsView />);
		fireEvent.click(await screen.findByTestId("v2-side-toggle"));
		expect(screen.queryByTestId("v2-bot-side-pane")).toBeNull();
		const detail = within(await screen.findByTestId("v2-bot-detail"));
		const midCard = await detail.findByTestId("v2-bot-memory-card");
		fireEvent.click(await within(midCard).findByRole("button", { name: "MEMORY.md（全局）" }));
		const doc = within(await screen.findByTestId("v2-bot-side-doc"));
		expect(doc.getByTestId("mock-md").textContent).toContain("优先输出 PDF 图表");
		fireEvent.click(doc.getByRole("button", { name: "编辑" }));
		const editor = doc.getByRole("textbox", { name: "编辑 MEMORY.md 长期记忆" }) as HTMLTextAreaElement;
		expect(editor.value).toContain("优先输出 PDF 图表");

		fireEvent.change(editor, { target: { value: "# 全局记忆" } });
		fireEvent.click(doc.getByTestId("v2-bot-doc-save"));
		await waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
		useConfirmStore.getState().settle(true);
		await waitFor(() =>
			expect(memoryDelete).toHaveBeenCalledWith(null, { layer: "global", kind: "file", file: "pdf.md" }),
		);
	});

	it("marks the workbench shell as a bot-shell container and exposes SOUL.md link button", async () => {
		setup();
		render(<BotSettingsView />);
		const detail = within(await screen.findByTestId("v2-bot-detail"));
		const shell = screen.getByTestId("v2-bot-settings").closest(".v2-bot-shell");
		expect(shell).not.toBeNull();
		const soulBtn = await detail.findByRole("button", { name: "SOUL.md" });
		expect(soulBtn.className).toContain("v2-bot-link");
	});
});
