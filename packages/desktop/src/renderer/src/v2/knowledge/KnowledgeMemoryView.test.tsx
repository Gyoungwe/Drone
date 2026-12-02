// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useToastsStore } from "../../stores/toasts";
import { KnowledgeMemoryView } from "./KnowledgeMemoryView";

vi.stubGlobal("React", React);

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useToastsStore.setState({ toasts: [] });
	vi.stubGlobal("requestAnimationFrame", () => 1);
	vi.stubGlobal("cancelAnimationFrame", () => undefined);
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
		expect(within(screen.getByRole("main")).getByText(/检出 312 个显著差异基因/)).toBeTruthy();
		expect(screen.getByText("已召回 12 次")).toBeTruthy();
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
		expect(tab(/^记忆/).textContent).toContain("4");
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
