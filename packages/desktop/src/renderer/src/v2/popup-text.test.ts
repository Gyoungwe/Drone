import { describe, expect, it } from "vitest";
import { parseInlines, parsePopupText } from "./popup-text";

describe("parseInlines", () => {
	it("splits bold and inline code out of plain text", () => {
		expect(parseInlines("插件 **Knowledge** 已加载 · `v0.5.1`")).toEqual([
			{ kind: "text", text: "插件 " },
			{ kind: "strong", text: "Knowledge" },
			{ kind: "text", text: " 已加载 · " },
			{ kind: "code", text: "v0.5.1" },
		]);
	});

	it("leaves unmatched markers as text", () => {
		expect(parseInlines("a ** b ` c")).toEqual([{ kind: "text", text: "a ** b ` c" }]);
	});
});

describe("parsePopupText", () => {
	it("splits paragraphs on blank lines and keeps single newlines inside a paragraph", () => {
		const blocks = parsePopupText("第一段\n续行\n\n第二段");
		expect(blocks).toEqual([
			{ kind: "p", inlines: [{ kind: "text", text: "第一段\n续行" }] },
			{ kind: "p", inlines: [{ kind: "text", text: "第二段" }] },
		]);
	});

	it("recognizes bullet and numbered lists", () => {
		expect(parsePopupText("- 一\n- **二**")).toEqual([
			{
				kind: "list",
				ordered: false,
				items: [[{ kind: "text", text: "一" }], [{ kind: "strong", text: "二" }]],
			},
		]);
		expect(parsePopupText("1. 甲\n2. 乙")[0]).toMatchObject({ kind: "list", ordered: true });
	});

	it("keeps fenced code verbatim, including blank lines inside it", () => {
		const blocks = parsePopupText("说明\n\n```bash\nrm -rf dist\n\nnpm run build\n```\n\n结尾");
		expect(blocks.map((b) => b.kind)).toEqual(["p", "code", "p"]);
		expect(blocks[1]).toEqual({ kind: "code", text: "rm -rf dist\n\nnpm run build" });
	});

	it("returns nothing for blank input", () => {
		expect(parsePopupText("  \n\n ")).toEqual([]);
	});
});
