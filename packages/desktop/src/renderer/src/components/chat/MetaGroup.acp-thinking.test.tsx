// @vitest-environment jsdom
import type { MetaItem } from "@drone/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useI18nStore } from "../../i18n";
import { MetaGroup } from "./MetaGroup";

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
});

afterEach(() => {
	cleanup();
});

describe("MetaGroup ThinkingRow ACP formatting", () => {
	it("renders ACP thinking as structured prose, tool chip, and plan list without raw protocol markers", () => {
		const rawThinking = [
			"先核查样本批次变量。",
			"[Antigravity tool: grep_search design_matrix.R — completed]",
			"[Antigravity plan]",
			"- [completed] 读取样本表",
			"- [in_progress] 整理 DESeq2 设计公式",
			"- [pending] 输出 R 代码",
			"已完成共线性核验。",
		].join("\n");

		const items: MetaItem[] = [
			{
				thinking: rawThinking,
				tools: [],
			},
		];

		const { container } = render(<MetaGroup items={items} working={false} />);
		// Expand outer MetaGroup
		const outerSummary = container.querySelector("details > summary");
		expect(outerSummary).toBeTruthy();
		if (outerSummary) fireEvent.click(outerSummary);

		const body = screen.getByTestId("thinking-acp-body");
		expect(body.textContent).not.toContain("[Antigravity tool:");
		expect(body.textContent).not.toContain("[Antigravity plan]");
		expect(body.textContent).not.toContain("- [completed]");

		const proseBlocks = screen.getAllByTestId("v2-step-prose");
		expect(proseBlocks).toHaveLength(2);
		expect(proseBlocks[0]?.textContent).toBe("先核查样本批次变量。");
		expect(proseBlocks[1]?.textContent).toBe("已完成共线性核验。");

		const toolRow = screen.getByTestId("thinking-acp-tool");
		expect(toolRow.textContent).toContain("grep_search design_matrix.R");
		expect(toolRow.className).toContain("is-done");

		const planList = screen.getByTestId("thinking-acp-plan");
		const planItems = planList.querySelectorAll(".v2-step-plan-item");
		expect(planItems).toHaveLength(3);
		expect(planItems[0]?.className).toContain("is-completed");
		expect(planItems[0]?.textContent).toBe("读取样本表");
		expect(planItems[1]?.className).toContain("is-in_progress");
		expect(planItems[2]?.className).toContain("is-pending");
	});

	it("preserves plain non-ACP thinking text without regression", () => {
		const items: MetaItem[] = [
			{
				thinking: "普通模型的两段思考。\n第二行内容。",
				tools: [],
			},
		];

		const { container } = render(<MetaGroup items={items} working={false} />);
		const outerSummary = container.querySelector("details > summary");
		if (outerSummary) fireEvent.click(outerSummary);

		expect(screen.queryByTestId("thinking-acp-body")).toBeNull();
		expect(container.textContent).toContain("普通模型的两段思考。");
		expect(container.textContent).toContain("第二行内容。");
	});
});

describe("MetaGroup long ACP thinking", () => {
	it("keeps a 26k thought collapsed during tool work but allows a manual reopen", () => {
		const thinking = "思考".repeat(13_001);
		const baseItems: MetaItem[] = [{ thinking, tools: [] }];
		const { rerender } = render(<MetaGroup items={baseItems} working={false} />);

		let thoughtDetails = screen.getByTestId("thinking-details") as HTMLDetailsElement;
		fireEvent.click(thoughtDetails.querySelector("summary") as HTMLElement);
		expect(thoughtDetails.open).toBe(true);
		expect(thoughtDetails.textContent?.length).toBeGreaterThan(26_000);

		const activeItems: MetaItem[] = [
			{
				thinking,
				tools: [{ key: "tool", id: "tool", name: "read", args: "{}", output: "", state: "running" }],
			},
		];
		rerender(<MetaGroup items={activeItems} working />);
		thoughtDetails = screen.getByTestId("thinking-details") as HTMLDetailsElement;
		expect(thoughtDetails.open).toBe(false);

		fireEvent.click(thoughtDetails.querySelector("summary") as HTMLElement);
		const updatedItems: MetaItem[] = [
			{
				thinking,
				tools: [
					{ key: "tool", id: "tool", name: "read", args: '{"path":"a"}', output: "", state: "running" },
				],
			},
		];
		rerender(<MetaGroup items={updatedItems} working />);
		thoughtDetails = screen.getByTestId("thinking-details") as HTMLDetailsElement;
		expect(thoughtDetails.open).toBe(true);
	});
});
