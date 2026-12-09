// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import MarkdownRender, { setCustomComponents } from "markstream-react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { ChatTableBlock, serializeTableNode } from "./ChatTableBlock";

const clipboard = vi.hoisted(() => ({
	writeText: vi.fn(async (_text: string) => undefined),
}));

const TABLE_MARKDOWN_ID = "chat-table-block-test";
setCustomComponents(TABLE_MARKDOWN_ID, { table: ChatTableBlock });

const SAMPLE_TABLE = [
	"| Gene | log2FC | adj.P | Pathway |",
	"| :--- | ---: | ---: | :--- |",
	"| TP53 | 2.41 | 1.2e-6 | Cell cycle |",
	"| MYC | -1.85 | 4.8e-5 | Proliferation |",
].join("\n");

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	clipboard.writeText.mockClear();
	clipboard.writeText.mockResolvedValue(undefined);
	vi.stubGlobal("navigator", {
		...navigator,
		clipboard: { writeText: clipboard.writeText },
	});
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("ChatTableBlock", () => {
	it("renders a card-wrapped table with top-right copy icon button and copies GFM markdown", async () => {
		render(
			React.createElement(MarkdownRender, {
				customId: TABLE_MARKDOWN_ID,
				content: SAMPLE_TABLE,
				final: true,
				fade: false,
				smoothStreaming: false,
			}),
		);

		const card = await screen.findByTestId("chat-table-block");
		expect(card.classList.contains("chat-table-card")).toBe(true);
		expect(card.querySelector(".chat-table-scroll table")).not.toBeNull();
		expect(card.textContent).toContain("TP53");
		expect(card.textContent).toContain("MYC");

		const copyBtn = screen.getByTestId("chat-table-copy");
		expect(copyBtn.getAttribute("aria-label")).toBe("复制表格");
		expect(copyBtn.querySelector("svg")).not.toBeNull();
		expect(screen.getByRole("tooltip").textContent).toBe("复制表格");

		fireEvent.click(copyBtn);
		await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledTimes(1));
		const copied = clipboard.writeText.mock.calls[0]?.[0] ?? "";
		expect(copied).toContain("| Gene | log2FC | adj.P | Pathway |");
		expect(copied).toContain("| TP53 | 2.41 | 1.2e-6 | Cell cycle |");
		expect(copied).toContain("| MYC | -1.85 | 4.8e-5 | Proliferation |");
		await waitFor(() => expect(copyBtn.getAttribute("aria-label")).toBe("已复制"));
	});

	it("serializes AST cells when raw markdown is absent and escapes pipes and line breaks", () => {
		const markdown = serializeTableNode({
			type: "table",
			raw: "",
			header: {
				type: "table_row",
				raw: "",
				cells: [
					{
						type: "table_cell",
						header: true,
						align: "left",
						raw: "",
						children: [{ type: "text", content: "Key", raw: "Key" }],
					},
					{
						type: "table_cell",
						header: true,
						align: "right",
						raw: "",
						children: [{ type: "text", content: "Value", raw: "Value" }],
					},
				],
			},
			rows: [
				{
					type: "table_row",
					raw: "",
					cells: [
						{
							type: "table_cell",
							header: false,
							raw: "",
							children: [{ type: "text", content: "A|B", raw: "A|B" }],
						},
						{
							type: "table_cell",
							header: false,
							raw: "",
							children: [{ type: "text", content: "line1\nline2", raw: "line1\nline2" }],
						},
					],
				},
			],
		});

		expect(markdown).toBe(["| Key | Value |", "| :--- | ---: |", "| A\\|B | line1 line2 |"].join("\n"));
	});
});
