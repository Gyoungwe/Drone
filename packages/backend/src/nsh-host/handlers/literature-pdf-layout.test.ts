import { expect, it } from "vitest";
import {
	attachPageFigureBlock,
	detectPageHasEmbeddedImages,
	extractStructuredPageLayout,
} from "./literature-pdf-layout";

const VIEWPORT = { width: 612, height: 792, transform: [1, 0, 0, 1, 0, 0] };
const IDENTITY_TRANSFORM = (_m1: number[], m2: number[]) => m2;

it("reconstructs missing word spaces from horizontal gaps while preserving kerning-split words", () => {
	const content = {
		items: [
			{ str: "Tracer", transform: [11, 0, 0, 11, 72, 120], width: 32 },
			{ str: "program", transform: [11, 0, 0, 11, 108, 120], width: 42 },
			{ str: "runs", transform: [11, 0, 0, 11, 154, 120], width: 22 },
			{ str: "the", transform: [11, 0, 0, 11, 180, 120], width: 16 },
			{ str: "diagnostics", transform: [11, 0, 0, 11, 200, 120], width: 55 },
			{ str: "in", transform: [11, 0, 0, 11, 259, 120], width: 10 },
			{ str: "the", transform: [11, 0, 0, 11, 273, 120], width: 16 },
			{ str: "R/directory", transform: [11, 0, 0, 11, 293, 120], width: 54 },
			{ str: "file", transform: [11, 0, 0, 11, 351, 120], width: 16 },
			{ str: "betts.R", transform: [11, 0, 0, 11, 371, 120], width: 34 },
			// Kerning-split word on next line: tiny gap (0.2 < 0.12 * 11 = 1.32)
			{ str: "fi", transform: [11, 0, 0, 11, 72, 134], width: 8 },
			{ str: "gure", transform: [11, 0, 0, 11, 80.2, 134], width: 22 },
		],
	};

	const layout = extractStructuredPageLayout(content, VIEWPORT, IDENTITY_TRANSFORM);
	expect(layout.text).toBe("Tracer program runs the diagnostics in the R/directory file betts.R figure");
	expect(layout.spans.join("")).toContain(">Tracer </span>");
	expect(layout.spans.join("")).toContain(">the </span>");
	expect(layout.spans.join("")).toContain(">file </span>");
	expect(layout.spans.join("")).toContain(">fi</span><span");
});

const STRUCTURED_PAGE_CONTENT = {
	styles: {
		F_MONO: { fontFamily: "monospace" },
		F_BODY: { fontFamily: "sans-serif" },
	},
	items: [
		{ str: "1. Introduction", transform: [18, 0, 0, 18, 72, 80], width: 150, fontName: "F_BOLD" },
		{
			str: "First paragraph line one introduces the model.",
			transform: [11, 0, 0, 11, 72, 115],
			width: 280,
			fontName: "F_BODY",
		},
		{
			str: "It continues smoothly on line two.",
			transform: [11, 0, 0, 11, 72, 129],
			width: 210,
			fontName: "F_BODY",
		},
		{
			str: "Second paragraph starts after a larger vertical gap.",
			transform: [11, 0, 0, 11, 72, 156],
			width: 300,
			fontName: "F_BODY",
		},
		{ str: "library(tracer)", transform: [10, 0, 0, 10, 84, 184], width: 110, fontName: "F_MONO" },
		{
			str: "run_diagnostics('betts.R')",
			transform: [10, 0, 0, 10, 84, 196],
			width: 170,
			fontName: "F_MONO",
		},
		{
			str: "- Supports multi-chain traces",
			transform: [11, 0, 0, 11, 84, 224],
			width: 180,
			fontName: "F_BODY",
		},
		{
			str: "Figure 1. Posterior trace diagnostics across chains.",
			transform: [10, 0, 0, 10, 72, 260],
			width: 280,
			fontName: "F_BODY",
		},
		{
			str: "Shaded bands indicate 95% credible intervals.",
			transform: [10, 0, 0, 10, 72, 273],
			width: 240,
			fontName: "F_BODY",
		},
	],
};

it("builds structured heading, paragraph, code, list, caption, and figure blocks with clean paragraph breaks", () => {
	const layout = extractStructuredPageLayout(STRUCTURED_PAGE_CONTENT, VIEWPORT, IDENTITY_TRANSFORM);
	expect(layout.hasFigureCaption).toBe(true);
	expect(layout.blocks.map((b) => b.kind)).toEqual([
		"heading",
		"paragraph",
		"paragraph",
		"code",
		"list",
		"caption",
	]);
	expect(layout.blocks[0]).toMatchObject({ kind: "heading", level: 1, text: "1. Introduction" });
	expect(layout.blocks[1]?.text).toBe(
		"First paragraph line one introduces the model. It continues smoothly on line two.",
	);
	expect(layout.blocks[2]?.text).toBe("Second paragraph starts after a larger vertical gap.");
	expect(layout.blocks[3]?.text).toBe("library(tracer)\nrun_diagnostics('betts.R')");
	expect(layout.blocks[5]?.text).toBe(
		"Figure 1. Posterior trace diagnostics across chains. Shaded bands indicate 95% credible intervals.",
	);
	expect(layout.text).toContain("\n\n");

	const withFigure = attachPageFigureBlock(layout.blocks, {
		imageUrl: "data:image/png;base64,AAAA",
		width: 800,
		height: 600,
		pageNumber: 1,
	});
	const figIdx = withFigure.findIndex((b) => b.kind === "figure");
	const capIdx = withFigure.findIndex((b) => b.kind === "caption");
	expect(figIdx).toBeGreaterThan(-1);
	expect(figIdx).toBe(capIdx - 1);
	expect(withFigure[figIdx]).toMatchObject({
		kind: "figure",
		imageUrl: "data:image/png;base64,AAAA",
		width: 800,
		height: 600,
	});
});

it("detects embedded PDF image operators safely", async () => {
	const hasImg = await detectPageHasEmbeddedImages(
		{ getOperatorList: async () => ({ fnArray: [10, 85, 12] }) },
		{ paintImageXObject: 85 },
	);
	expect(hasImg).toBe(true);

	const noImg = await detectPageHasEmbeddedImages(
		{ getOperatorList: async () => ({ fnArray: [10, 12] }) },
		{ paintImageXObject: 85 },
	);
	expect(noImg).toBe(false);
});
