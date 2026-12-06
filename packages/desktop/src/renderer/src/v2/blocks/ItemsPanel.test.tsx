// @vitest-environment jsdom
import type { ItemRecord, WaitRecord } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("React", React);

const pi = {
	listItems: vi.fn(),
	listWaits: vi.fn(),
	answerItem: vi.fn(),
	closeItem: vi.fn(),
	listAllSessions: vi.fn(),
	openSession: vi.fn(),
	onItemsChanged: vi.fn(() => () => undefined),
};

vi.mock("../../api", () => ({ getPi: () => pi }));

import { useItemsStore } from "../../stores/items";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useUiStore } from "../../stores/ui";
import { useConfirmStore } from "../confirm-store";
import { ItemsPanel } from "./ItemsPanel";

const NEEDS_YOU: ItemRecord = {
	id: "item-decision",
	projectId: "/work/rna",
	title: "确认差异分析显著性阈值",
	doneMeans: "生成差异基因表并通过螳螂复核",
	status: "needs_you",
	asks: [
		{
			id: "ask-1",
			question: "采用哪套阈值？",
			options: ["padj < 0.05 且 |log2FC| >= 1", "padj < 0.01"],
			recommended: 0,
		},
	],
	comments: [],
	linkedSessions: ["s-1"],
	linkedRuns: [],
	linkedHandoffs: [],
	linkedArtifacts: [],
	version: 1,
	createdAt: "2026-12-04T09:00:00Z",
	updatedAt: "2026-12-04T10:00:00Z",
};

const WAITING: ItemRecord = {
	...NEEDS_YOU,
	id: "item-wait",
	title: "等待集群比对任务结束",
	status: "waiting",
	waitingOn: "等待 Slurm 作业 #4021 完成",
	asks: [],
};

const WAIT_REC: WaitRecord = {
	id: "w-1",
	itemId: "item-wait",
	botId: "analysis",
	eventTopic: "compute.job_finished",
	deadlineAt: "2026-12-04T22:00:00Z",
	prompt: "收集比对结果",
	once: true,
	status: "armed",
	createdAt: "2026-12-04T09:00:00Z",
};

const LONG_COPY =
	"这是一段超过一百二十个字的科研背景与完成标准说明，包含单细胞测序批次校正参数、差异基因显著性筛选阈值、通路富集结果复核以及图表导出格式要求，用于验证桌面端默认两行截断并在点击展开全文后完整显示。";

function buildFourLongItems(): ItemRecord[] {
	const result: ItemRecord[] = [];
	for (const idx of [1, 2, 3, 4]) {
		result.push({
			...NEEDS_YOU,
			id: `item-many-${idx}`,
			title: `待定事项 #${idx}`,
			description: idx === 1 ? LONG_COPY : undefined,
			doneMeans: idx === 1 ? LONG_COPY : "完成结果校验",
			asks: [
				{
					id: `ask-${idx}`,
					question: idx === 1 ? LONG_COPY : "请确认方案",
					options: [
						"采用完整默认阈值 padj < 0.05 且 |log2FC| >= 1.0 并导出全部结果图表",
						"放宽至 FDR < 0.10 重新计算",
					],
					recommended: 0,
				},
			],
		});
	}
	return result;
}

beforeEach(() => {
	vi.clearAllMocks();
	sessionStorage.clear();
	useConfirmStore.setState({ pending: null });
	useUiStore.setState({ view: "projects", resourcePreview: null });
	useSessionsStore.setState({ sessions: [], activeSessionId: null });
	useProjectsStore.setState({ allSessions: [], addedProjects: [], selectedCwd: null });
	useItemsStore.setState({
		items: [],
		waits: [],
		needsYouCount: 0,
		loading: false,
		loaded: false,
		error: null,
		answeringId: null,
		closingId: null,
		panelCollapsed: false,
	});
});

afterEach(() => cleanup());

describe("ItemsPanel", () => {
	it("renders needs_you ask options, highlights recommended, and calls answerItem on click", async () => {
		pi.listItems.mockResolvedValue([NEEDS_YOU, WAITING]);
		pi.listWaits.mockResolvedValue([WAIT_REC]);
		pi.answerItem.mockResolvedValue({ ...NEEDS_YOU, status: "in_progress" });

		render(<ItemsPanel />);
		const recBtn = await screen.findByTestId("v2-item-opt-recommended");
		expect(recBtn.textContent).toContain("padj < 0.05");

		fireEvent.click(recBtn);
		await waitFor(() =>
			expect(pi.answerItem).toHaveBeenCalledWith("item-decision", "padj < 0.05 且 |log2FC| >= 1"),
		);

		const activeTab = screen.getByRole("tab", { name: /进行中|Active/ });
		fireEvent.click(activeTab);
		expect(await screen.findByText(/等待 Slurm 作业/)).toBeTruthy();
		expect(screen.getByTestId("v2-item-waits").textContent).toContain("compute.job_finished");
	});

	it("preserves custom input on answerItem failure and guards duplicate concurrent answers", async () => {
		pi.listItems.mockResolvedValue([NEEDS_YOU]);
		pi.listWaits.mockResolvedValue([]);
		pi.answerItem.mockRejectedValueOnce(new Error("main frame required"));

		render(<ItemsPanel />);
		const input = (await screen.findByRole("textbox")) as HTMLInputElement;
		fireEvent.change(input, { target: { value: "保留我的自定义答复" } });
		fireEvent.click(screen.getByTestId("v2-item-custom-submit"));

		await waitFor(() => expect(pi.answerItem).toHaveBeenCalledTimes(1));
		// Input text must be preserved when answerItem rejects.
		expect(input.value).toBe("保留我的自定义答复");
	});

	it("ignores Enter during CJK IME composition and submits on non-composing Enter", async () => {
		pi.listItems.mockResolvedValue([NEEDS_YOU]);
		pi.listWaits.mockResolvedValue([]);
		pi.answerItem.mockResolvedValue({ ...NEEDS_YOU, status: "in_progress" });

		render(<ItemsPanel />);
		const input = (await screen.findByRole("textbox")) as HTMLInputElement;
		fireEvent.change(input, { target: { value: "使用新阈值" } });

		// IME composing (nativeEvent.isComposing = true) must NOT submit
		fireEvent.keyDown(input, { key: "Enter", isComposing: true });
		// Safari/WebKit fallback (keyCode = 229) must NOT submit
		fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
		expect(pi.answerItem).not.toHaveBeenCalled();

		// Non-composing Enter MUST submit
		fireEvent.keyDown(input, { key: "Enter", isComposing: false, keyCode: 13 });
		await waitFor(() => expect(pi.answerItem).toHaveBeenCalledWith("item-decision", "使用新阈值"));
	});

	it("clamps long fields, stacks long options, and folds lists with more than 3 items", async () => {
		pi.listItems.mockResolvedValue(buildFourLongItems());
		pi.listWaits.mockResolvedValue([]);

		render(<ItemsPanel />);
		const cards = await screen.findAllByTestId("v2-item-needs-you");
		expect(cards).toHaveLength(3);
		expect(cards[0]?.querySelector(".v2-item-options")?.className).toContain("is-stacked");

		const desc = screen.getByTestId("v2-item-desc");
		const descToggle = screen.getByTestId("v2-item-desc-toggle");
		expect(desc.getAttribute("data-clamped")).toBe("true");
		fireEvent.click(descToggle);
		expect(desc.getAttribute("data-clamped")).toBe("false");
		fireEvent.click(descToggle);
		expect(desc.getAttribute("data-clamped")).toBe("true");

		const moreBtn = screen.getByTestId("v2-items-more-toggle");
		expect(moreBtn.getAttribute("aria-expanded")).toBe("false");
		fireEvent.click(moreBtn);
		expect(screen.getAllByTestId("v2-item-needs-you")).toHaveLength(4);
		fireEvent.click(moreBtn);
		expect(screen.getAllByTestId("v2-item-needs-you")).toHaveLength(3);
	});
});

describe("ItemsPanel close & collapse", () => {
	it("closes active items after confirm, removes done items directly, and collapses/expands panel with new needs_you alert", async () => {
		const doneItem: ItemRecord = {
			...NEEDS_YOU,
			id: "item-done",
			title: "已完成差异表达分析",
			status: "done",
			asks: [],
		};
		pi.listItems.mockResolvedValue([NEEDS_YOU, doneItem]);
		pi.listWaits.mockResolvedValue([]);
		pi.closeItem.mockResolvedValue(null);

		render(<ItemsPanel />);
		await screen.findByTestId("v2-item-needs-you");

		fireEvent.click(screen.getByTestId("v2-item-close"));
		expect(useConfirmStore.getState().pending).not.toBeNull();
		useConfirmStore.getState().settle(false);
		expect(pi.closeItem).not.toHaveBeenCalled();

		fireEvent.click(screen.getByTestId("v2-item-close"));
		useConfirmStore.getState().settle(true);
		await waitFor(() => expect(pi.closeItem).toHaveBeenCalledWith("item-decision"));

		fireEvent.click(screen.getByRole("tab", { name: /已完成|Done/ }));
		await screen.findByTestId("v2-item-row");
		fireEvent.click(screen.getByTestId("v2-item-close"));
		expect(useConfirmStore.getState().pending).toBeNull();
		await waitFor(() => expect(pi.closeItem).toHaveBeenCalledWith("item-done"));

		fireEvent.click(screen.getByTestId("v2-items-collapse"));
		const bar = await screen.findByTestId("v2-items-collapsed-bar");
		expect(bar.getAttribute("data-has-new-needs-you")).toBe("false");

		const freshNeedsYou: ItemRecord = { ...NEEDS_YOU, id: "item-fresh" };
		useItemsStore.setState({ items: [NEEDS_YOU, freshNeedsYou] });
		expect(await screen.findByTestId("v2-items-new-needs-you")).toBeTruthy();

		fireEvent.click(screen.getByTestId("v2-items-expand"));
		expect(await screen.findByTestId("v2-items-panel")).toBeTruthy();
	});
});

describe("ItemsPanel jump to result", () => {
	it("jumps to live session + artifact preview and history session + artifact preview", async () => {
		const liveItem: ItemRecord = {
			...NEEDS_YOU,
			id: "item-live",
			linkedSessions: ["s-live"],
			linkedArtifacts: ["/work/rna/results/volcano.png"],
		};
		const historyItem: ItemRecord = {
			...NEEDS_YOU,
			id: "item-hist",
			status: "done",
			asks: [],
			linkedSessions: ["s-hist"],
			linkedArtifacts: ["/work/rna/results/report.md"],
		};
		const openFromHistory = vi.fn(async () => undefined);
		const switchSession = vi.fn();
		useSessionsStore.setState({
			sessions: [{ sessionId: "s-live", cwd: "/work/rna", createdAt: 1, modifiedAt: 1 }],
			switchSession,
			openFromHistory,
		} as never);
		pi.listAllSessions.mockResolvedValue([
			{
				sessionId: "s-hist",
				sessionFile: "/tmp/s-hist.jsonl",
				cwd: "/work/rna",
				createdAt: 1,
				modifiedAt: 1,
			},
		]);
		pi.listItems.mockResolvedValue([liveItem, historyItem]);
		pi.listWaits.mockResolvedValue([]);

		render(<ItemsPanel />);
		fireEvent.click(await screen.findByTestId("v2-item-jump-result"));
		await waitFor(() => expect(switchSession).toHaveBeenCalledWith("s-live"));
		expect(useUiStore.getState().view).toBe("chat");
		expect(useUiStore.getState().resourcePreview?.label).toBe("volcano.png");

		fireEvent.click(screen.getByRole("tab", { name: /已完成|Done/ }));
		fireEvent.click(await screen.findByTestId("v2-item-jump-result"));
		await waitFor(() => expect(openFromHistory).toHaveBeenCalledWith("/tmp/s-hist.jsonl"));
		expect(useUiStore.getState().resourcePreview?.label).toBe("report.md");
	});

	it("jumps to project space when an item only has projectId", async () => {
		const projectOnlyItem: ItemRecord = {
			...NEEDS_YOU,
			id: "item-proj",
			status: "waiting",
			asks: [],
			linkedSessions: [],
			linkedArtifacts: [],
			projectId: "/work/rna",
		};
		useProjectsStore.setState({ addedProjects: ["/work/rna"] });
		pi.listItems.mockResolvedValue([projectOnlyItem]);
		pi.listWaits.mockResolvedValue([]);

		render(<ItemsPanel />);
		fireEvent.click(await screen.findByTestId("v2-item-jump-result"));
		await waitFor(() => expect(useUiStore.getState().view).toBe("projects"));
		expect(useProjectsStore.getState().selectedCwd).toBe("/work/rna");
	});
});
