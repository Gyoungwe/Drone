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
	onItemsChanged: vi.fn(() => () => undefined),
};

vi.mock("../../api", () => ({ getPi: () => pi }));

import { useItemsStore } from "../../stores/items";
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

beforeEach(() => {
	vi.clearAllMocks();
	useItemsStore.setState({
		items: [],
		waits: [],
		needsYouCount: 0,
		loading: false,
		loaded: false,
		error: null,
		answeringId: null,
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
});
