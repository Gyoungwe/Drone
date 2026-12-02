// @vitest-environment jsdom
import type { MemoryEntryView } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useToastsStore } from "../../stores/toasts";
import { KnowledgeMemoryView } from "./KnowledgeMemoryView";

vi.stubGlobal("React", React);

const entry = (over: Partial<MemoryEntryView> & Pick<MemoryEntryView, "ref" | "title">): MemoryEntryView => ({
	layer: over.ref.layer,
	kind: over.ref.kind,
	description: "",
	body: "",
	type: "project",
	author: null,
	authorKind: "user",
	claim: "fact",
	legacy: false,
	reviewAs: "fact",
	externallyModified: false,
	userEdited: false,
	createdAt: 1_790_000_000_000,
	...over,
});

const PROJECT = entry({
	ref: { layer: "project", kind: "file", file: "qc.md" },
	title: "S07_Tumor 线粒体占比超阈值，已剔除",
	body: "mt_pct 24.8% > 15%",
	authorKind: "bot",
	author: "bot:review",
	botId: "review",
});
const NOTE = entry({
	ref: { layer: "project", kind: "observation", id: 7 },
	title: "跑过一次 DESeq2",
	claim: null,
	reviewAs: "judgment",
	authorKind: "system",
});
const GLOBAL = entry({
	ref: { layer: "global", kind: "file", file: "style.md" },
	title: "图表一律用无衬线字体",
	claim: "judgment",
});

function stubMemory() {
	const pi = {
		memoryEntries: vi.fn(async () => ({
			projectAvailable: true,
			project: [PROJECT, NOTE],
			global: [GLOBAL],
		})),
		memoryRevisions: vi.fn(async () => ({ total: 1, items: [] })),
		listBots: vi.fn(async () => [{ id: "review", name: "review", avatar: "mantis" }]),
		memoryCreate: vi.fn(async () => ({
			ref: { layer: "global", kind: "file", file: "n.md" },
			revisionId: 41,
		})),
		memoryEdit: vi.fn(async () => ({ revisionId: 42 })),
		memoryDelete: vi.fn(async () => ({ removed: true })),
		memoryUndo: vi.fn(async () => ({})),
		memoryClearProject: vi.fn(async () => ({ cleared: 1 })),
	};
	vi.stubGlobal("pi", pi);
	return pi;
}

beforeEach(() => {
	useSessionsStore.setState({ cwd: "/work/liver-hcc" });
	useI18nStore.setState({ language: "zh" });
	useToastsStore.setState({ toasts: [] });
	vi.stubGlobal("requestAnimationFrame", () => 1);
	vi.stubGlobal("cancelAnimationFrame", () => undefined);
	stubMemory();
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

const tab = (name: RegExp) => screen.getByRole("tab", { name });

describe("KnowledgeMemoryView", () => {
	it("opens on the Wiki graph with the sample concept network", () => {
		render(<KnowledgeMemoryView />);
		expect(screen.getByRole("heading", { name: "知识与记忆" })).toBeTruthy();
		expect(tab(/^Wiki 网络/).getAttribute("aria-selected")).toBe("true");
		const graph = screen.getByRole("img", { name: "科研概念 Wiki 关系网" });
		expect(within(graph).getByText("[[TOX]]")).toBeTruthy();
		expect(graph.querySelectorAll("[data-node-id]")).toHaveLength(7);
		fireEvent.click(screen.getByRole("tab", { name: "词条目录" }));
		expect(screen.getAllByRole("button", { name: "查看关联" })).toHaveLength(7);
	});

	it("switches across the three layers", () => {
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		expect(screen.getByText("sample_metadata_48patients.csv")).toBeTruthy();
		fireEvent.click(tab(/^记忆/));
		fireEvent.click(tab(/^Wiki 网络/));
		expect(screen.getByRole("img", { name: "科研概念 Wiki 关系网" })).toBeTruthy();
		fireEvent.click(tab(/^知识库/));
		fireEvent.click(screen.getByRole("tab", { name: /^样本表格/ }));
		expect(screen.queryByText("GSE214092_HCC_48paired_raw.h5ad")).toBeNull();
	});

	it("reads a paper, jumps to a highlighted Wiki entry and cites a passage into memory", () => {
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		fireEvent.click(screen.getAllByRole("button", { name: "阅读原文" })[0] as HTMLElement);
		const reader = screen.getByTestId("kn-reader");
		expect(within(reader).getByText("摘要（Abstract）")).toBeTruthy();
		expect(screen.getByText("● 正在左侧阅读原文")).toBeTruthy();
		fireEvent.click(within(reader).getAllByRole("button", { name: "+ 摘录为记忆" })[0] as HTMLElement);
		expect(useToastsStore.getState().toasts.at(-1)?.titleKey).toBe("memoryPage.v2.toast.cited");
		fireEvent.click(within(reader).getAllByTitle("点击跳转至 Wiki 词条 [[TOX]]")[0] as HTMLElement);
		expect(tab(/^Wiki 网络/).getAttribute("aria-selected")).toBe("true");
		expect(screen.getByRole("complementary").textContent).toContain("[[TOX]]");
	});

	it("shows the CSV table with the excluded QC row flagged", () => {
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		fireEvent.doubleClick(screen.getByRole("button", { name: "sample_metadata_48patients.csv" }));
		const reader = screen.getByTestId("kn-reader");
		const flagged = within(reader).getByText("Excluded (>15%)").closest("tr");
		expect(flagged?.hasAttribute("data-warn")).toBe(true);
		expect(within(reader).getByText("第 07 行质控标注（S07_Tumor）")).toBeTruthy();
		fireEvent.click(within(reader).getByRole("button", { name: "← 返回知识库" }));
		expect(screen.queryByTestId("kn-reader")).toBeNull();
	});
});

describe("KnowledgeMemoryView memory layer (host memory API)", () => {
	it("the memory layer shows real entries for the current project and both layers", async () => {
		render(<KnowledgeMemoryView initialLayer="memory" />);
		expect(await screen.findByText("S07_Tumor 线粒体占比超阈值，已剔除")).toBeTruthy();
		expect(window.pi.memoryEntries).toHaveBeenCalledWith("/work/liver-hcc");
		expect(screen.getByText("项目记忆 · liver-hcc")).toBeTruthy();
		expect(screen.getByText("全局记忆 · 所有项目通用")).toBeTruthy();
		expect(screen.getByText("待核对", { exact: false })).toBeTruthy();
		expect(tab(/^记忆/).textContent).toContain("3");
		fireEvent.change(screen.getByRole("searchbox"), { target: { value: "无衬线" } });
		expect(screen.getAllByTestId("v2-kn-memory-row")).toHaveLength(1);
	});

	it("edits, deletes with undo, and notes a new point through the host memory API", async () => {
		const pi = stubMemory();
		render(<KnowledgeMemoryView initialLayer="memory" />);
		const row = (await screen.findByText("图表一律用无衬线字体")).closest(
			"[data-testid=v2-kn-memory-row]",
		) as HTMLElement;
		fireEvent.click(within(row).getByRole("button", { name: "改" }));
		const dialog = screen.getByRole("dialog");
		fireEvent.change(within(dialog).getByPlaceholderText("一句话标题"), {
			target: { value: "图表用无衬线字体" },
		});
		fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
		await waitFor(() =>
			expect(pi.memoryEdit).toHaveBeenCalledWith(
				"/work/liver-hcc",
				GLOBAL.ref,
				expect.objectContaining({ title: "图表用无衬线字体", claim: "judgment" }),
			),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		fireEvent.click(screen.getByRole("button", { name: "撤销" }));
		await waitFor(() => expect(pi.memoryUndo).toHaveBeenCalledWith("/work/liver-hcc", 42));

		fireEvent.click(screen.getByRole("button", { name: "+ 记一条" }));
		const add = screen.getByRole("dialog");
		fireEvent.change(within(add).getByPlaceholderText("一句话标题"), {
			target: { value: "随访数据只用 2024 版" },
		});
		fireEvent.click(within(add).getByRole("button", { name: "保存" }));
		await waitFor(() =>
			expect(pi.memoryCreate).toHaveBeenCalledWith(
				"/work/liver-hcc",
				expect.objectContaining({
					layer: "project",
					kind: "file",
					claim: "fact",
					title: "随访数据只用 2024 版",
				}),
			),
		);
	});
});
