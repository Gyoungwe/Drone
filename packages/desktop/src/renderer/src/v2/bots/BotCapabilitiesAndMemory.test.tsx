// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bot, botsBridge } from "../../components/bots/fixtures/bot-fixtures";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { BotSettingsView } from "./BotSettingsView";

vi.stubGlobal("React", React);

vi.mock("markstream-react", () => ({
	default: ({ content }: { content: string }) => <div data-testid="mock-md">{content}</div>,
}));

beforeEach(() => {
	Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: "/work/rna-seq", models: [] });
	useSettingsStore.setState({ modelPrefs: null });
	useBotsStore.setState(useBotsStore.getInitialState());
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("T839c — Bot tool grouping & scoped global/project memory", () => {
	it("groups built-in and first-party extension tools without falling into ungrouped", async () => {
		const bridge = botsBridge([
			bot("main", {
				name: "蜜蜂",
				main: true,
				avatar: "bee",
				tools: [
					"subagent",
					"studio_create_skill",
					"analysis_run",
					"evidence_capture",
					"knowledge_search",
					"memory_save",
				],
			}),
		]);
		vi.stubGlobal("pi", { ...bridge, fileAction: vi.fn(async () => null) });
		render(<BotSettingsView />);
		const detail = within(await screen.findByTestId("v2-bot-detail"));
		fireEvent.click(await detail.findByRole("button", { name: /内置工具/ }));
		expect(detail.getByText("委派子助手执行任务")).toBeTruthy();
		expect(detail.getByText("多代理与任务编排", { selector: ".v2-bot-tag" })).toBeTruthy();
		expect(detail.getByText("能力工坊 Studio", { selector: ".v2-bot-tag" })).toBeTruthy();
		expect(detail.getByText("生信分析与实验工具", { selector: ".v2-bot-tag" })).toBeTruthy();
		expect(detail.getByText("证据溯源与复核", { selector: ".v2-bot-tag" })).toBeTruthy();
		expect(detail.getByText("文献与知识库", { selector: ".v2-bot-tag" })).toBeTruthy();
		expect(detail.getByText("记忆与课题管理", { selector: ".v2-bot-tag" })).toBeTruthy();
		expect(detail.queryByText(/不在 Drone 自带清单里的方法/)).toBeNull();
		expect(detail.queryByText("未分组")).toBeNull();
	});

	it("opens and saves project memory independently from global memory", async () => {
		const bridge = botsBridge([bot("main", { name: "蜜蜂", main: true, avatar: "bee" })]);
		const memoryEdit = vi.fn(async () => ({ revisionId: 2 }));
		const memoryCreate = vi.fn(async () => ({
			ref: { layer: "project" as const, kind: "file" as const, file: "new.md" },
		}));
		const memoryDelete = vi.fn(async () => ({ removed: true }));
		vi.stubGlobal("pi", {
			...bridge,
			fileAction: vi.fn(async () => null),
			listBotRuns: vi.fn(async () => ({ runs: [], total: 0, offset: 0 })),
			listWaits: vi.fn(async () => []),
			memoryEntries: vi.fn(async () => ({
				global: [
					{
						ref: { layer: "global" as const, kind: "file" as const, file: "g.md" },
						layer: "global" as const,
						kind: "file" as const,
						title: "全局规范",
						body: "PDF 矢量图",
						type: "project" as const,
						author: "user",
						authorKind: "user" as const,
						claim: "fact" as const,
						legacy: false,
						reviewAs: "fact" as const,
						externallyModified: false,
						userEdited: false,
					},
				],
				project: [
					{
						ref: { layer: "project" as const, kind: "file" as const, file: "p.md" },
						layer: "project" as const,
						kind: "file" as const,
						title: "样本批次说明",
						body: "对照组共 3 批",
						type: "project" as const,
						author: "user",
						authorKind: "user" as const,
						claim: "fact" as const,
						legacy: false,
						reviewAs: "fact" as const,
						externallyModified: false,
						userEdited: false,
					},
				],
				projectAvailable: true,
			})),
			memoryEdit,
			memoryCreate,
			memoryDelete,
		});
		render(<BotSettingsView />);
		const side = within(await screen.findByTestId("v2-bot-side-pane"));
		const projectBlock = side.getByTestId("v2-bot-side-memory-project");
		expect(projectBlock.textContent).toContain("rna-seq");
		expect(projectBlock.textContent).toContain("1 条");
		fireEvent.click(within(projectBlock).getByRole("button", { name: "MEMORY.md（项目）" }));

		const doc = within(await screen.findByTestId("v2-bot-side-doc"));
		expect(doc.getByText("MEMORY.md（项目）")).toBeTruthy();
		expect(doc.getByTestId("mock-md").textContent).toContain("样本批次说明");
		expect(doc.getByTestId("mock-md").textContent).not.toContain("全局规范");

		fireEvent.click(doc.getByRole("button", { name: "编辑" }));
		const editor = doc.getByRole("textbox", { name: "编辑 MEMORY.md 长期记忆" }) as HTMLTextAreaElement;
		fireEvent.change(editor, { target: { value: "# 本项目记忆\n\n## 样本批次说明\n对照组共 4 批" } });
		fireEvent.click(doc.getByTestId("v2-bot-doc-save"));

		await waitFor(() =>
			expect(memoryEdit).toHaveBeenCalledWith(
				"/work/rna-seq",
				{ layer: "project", kind: "file", file: "p.md" },
				expect.objectContaining({ title: "样本批次说明", body: "对照组共 4 批" }),
			),
		);
		expect(memoryDelete).not.toHaveBeenCalled();
	});
});
