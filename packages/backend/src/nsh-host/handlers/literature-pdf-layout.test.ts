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

it("preserves paths, hyphens, explicit narrow spaces, code indentation, CJK wraps, and empty pages", () => {
	const content = {
		styles: { F_MONO: { fontFamily: "monospace" } },
		items: [
			// Small kerning gaps (1.6pt at 11pt = 0.145) around slash/hyphen/punctuation must NOT split tokens
			{ str: "R/", transform: [11, 0, 0, 11, 72, 100], width: 12 },
			{ str: "directory", transform: [11, 0, 0, 11, 85.6, 100], width: 45 },
			{ str: "self-", transform: [11, 0, 0, 11, 136, 100], width: 20 },
			{ str: "contained", transform: [11, 0, 0, 11, 157.6, 100], width: 48 },
			{ str: ",", transform: [11, 0, 0, 11, 207.2, 100], width: 3 },
			// Tight justified explicit space item (width 1.0 < 0.12 * 11 = 1.32) must still preserve space
			{ str: "tight", transform: [11, 0, 0, 11, 72, 114], width: 24 },
			{ str: " ", transform: [11, 0, 0, 11, 96, 114], width: 1.0 },
			{ str: "words", transform: [11, 0, 0, 11, 97, 114], width: 28 },
			// CJK wrapped paragraph must NOT insert ASCII space
			{ str: "本研究分析了线粒体基因组的", transform: [11, 0, 0, 11, 72, 142], width: 140 },
			{ str: "选择压力与进化速率。", transform: [11, 0, 0, 11, 72, 156], width: 110 },
			// Indented monospace code block preserves relative indent
			{ str: "def run(x):", transform: [10, 0, 0, 10, 72, 186], width: 66, fontName: "F_MONO" },
			{ str: "return x + 1", transform: [10, 0, 0, 10, 96, 198], width: 72, fontName: "F_MONO" },
		],
	};

	const layout = extractStructuredPageLayout(content, VIEWPORT, IDENTITY_TRANSFORM);
	expect(layout.blocks[0]?.text).toBe("R/directory self-contained, tight words");
	expect(layout.blocks[1]?.text).toBe("本研究分析了线粒体基因组的选择压力与进化速率。");
	expect(layout.blocks[2]).toMatchObject({ kind: "code", text: "def run(x):\n    return x + 1" });

	const empty = extractStructuredPageLayout({ items: [] }, VIEWPORT, IDENTITY_TRANSFORM);
	expect(empty).toEqual({ spans: [], text: "", blocks: [], hasFigureCaption: false });
});

it("orders two-column academic pages column-by-column without interleaving and rejects unsafe figure URLs", () => {
	const twoCol = {
		items: [
			// Full-width title spanning across center
			{
				str: "Mitogenome Evolution in Insects",
				transform: [18, 0, 0, 18, 120, 60],
				width: 370,
				fontName: "F_BOLD",
			},
			// Left column (x=50..270)
			{ str: "Left line one starts the", transform: [10, 0, 0, 10, 50, 110], width: 210 },
			{ str: "left column paragraph cleanly", transform: [10, 0, 0, 10, 50, 123], width: 210 },
			{ str: "without mixing right text.", transform: [10, 0, 0, 10, 50, 136], width: 210 },
			// Right column (x=330..550) at identical Y baselines
			{ str: "Right line one follows after", transform: [10, 0, 0, 10, 330, 110], width: 210 },
			{ str: "the entire left column finishes", transform: [10, 0, 0, 10, 330, 123], width: 210 },
			{ str: "and ends the body section.", transform: [10, 0, 0, 10, 330, 136], width: 210 },
			// Full-width caption at bottom
			{
				str: "Figure 2. Full-width phylogenetic tree spanning both columns.",
				transform: [10, 0, 0, 10, 72, 180],
				width: 450,
			},
		],
	};

	const layout = extractStructuredPageLayout(twoCol, VIEWPORT, IDENTITY_TRANSFORM);
	expect(layout.blocks.map((b) => b.kind)).toEqual(["heading", "paragraph", "paragraph", "caption"]);
	expect(layout.blocks[1]?.text).toBe(
		"Left line one starts the left column paragraph cleanly without mixing right text.",
	);
	expect(layout.blocks[2]?.text).toBe(
		"Right line one follows after the entire left column finishes and ends the body section.",
	);

	// Unsafe image URLs must never be attached as figure blocks
	for (const unsafeUrl of [
		"file:///etc/passwd",
		"/etc/hosts",
		"javascript:alert(1)",
		"https://evil.test/a.png",
	]) {
		const untouched = attachPageFigureBlock(layout.blocks, { imageUrl: unsafeUrl, pageNumber: 1 });
		expect(untouched.some((b) => b.kind === "figure")).toBe(false);
	}
});
