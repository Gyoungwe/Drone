// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { OPS, type PDFPageProxy } from "pdfjs-dist";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { LiteratureParallelView } from "./LiteratureParallelView";
import { LiteratureReaderTools } from "./LiteratureToolPopovers";
import { extractPdfFigureRegions } from "./pdf-figure-crops";
import { buildPdfParallelBlocks, type LitPdfTextSpan } from "./pdf-layout-blocks";
import { clearInlineTranslationCache } from "./use-inline-translation";

vi.stubGlobal("React", React);

beforeEach(() => {
	localStorage.clear();
	clearInlineTranslationCache();
	Element.prototype.scrollIntoView = vi.fn();
	useI18nStore.setState({ language: "zh" });
	(window as unknown as { pi: Record<string, unknown> }).pi = {
		getTranslationModel: vi.fn(async () => null),
		setTranslationModel: vi.fn(async (ref: string | null) => ref),
		translateLiteratureSelection: vi.fn(async (input: { text: string }) => ({
			translation: `译文：${input.text}`,
			terms: [],
			modelUsed: "deepseek/deepseek-chat",
		})),
	};
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("T840a Fix 1 — Top Layer popover='auto' + CSS Anchor Positioning", () => {
	it("wires popovertarget triggers to native popover='auto' panels for annotate and translate", () => {
		render(
			<LiteratureReaderTools
				hasPaper
				annotationTool={{
					mode: "none",
					highlightColor: "#c8d5b9",
					underlineColor: "#7d9369",
					underlineWidth: 2,
				}}
				onAnnotationToolChange={vi.fn()}
				highlightOnTranslate={false}
				onToggleHighlightOnTranslate={vi.fn()}
				selectionTranslateEnabled
				onToggleSelectionTranslate={vi.fn()}
				translationPlacement="sidebar"
				onTranslationPlacementChange={vi.fn()}
				parallelMode={false}
				onToggleParallelMode={vi.fn()}
				onAskPaper2Agent={vi.fn()}
			/>,
		);

		const annotateBtn = screen.getByTestId("lit-tool-annotate");
		const annotatePop = screen.getByTestId("lit-annotate-popover");
		expect(annotatePop.getAttribute("popover")).toBe("auto");
		expect(annotateBtn.getAttribute("popovertarget")).toBe(annotatePop.id);
		expect(annotateBtn.className).toContain("v2-lit-anchor-annotate");
		expect(annotatePop.className).toContain("is-anchor-annotate");

		const translateBtn = screen.getByTestId("lit-tool-translate-menu");
		const translatePop = screen.getByTestId("lit-translate-placement-popover");
		expect(translatePop.getAttribute("popover")).toBe("auto");
		expect(translateBtn.getAttribute("popovertarget")).toBe(translatePop.id);
		expect(translateBtn.className).toContain("v2-lit-anchor-translate");
		expect(translatePop.className).toContain("is-anchor-translate");
	});
});

const TWO_COL_SPANS: LitPdfTextSpan[] = [
	{
		key: "0",
		str: "Insect Science (2025) DOI: 10.1111/1744-7917",
		left: 40,
		top: 24,
		fontSize: 9,
		width: 260,
	},
	{
		key: "1",
		str: "Chromatin remodeling in migratory locusts",
		left: 40,
		top: 68,
		fontSize: 18,
		width: 420,
		isBold: true,
	},
	{
		key: "2",
		str: "Wei Zhang, Li Wang, Institute of Zoology",
		left: 40,
		top: 108,
		fontSize: 10,
		width: 320,
	},
	{ key: "3", str: "Abstract", left: 40, top: 160, fontSize: 12, width: 64, isBold: true },
	{ key: "4", str: "Locust phase polyphenism involves", left: 40, top: 184, fontSize: 10, width: 220 },
	{
		key: "5",
		str: "rapid chromatin accessibility shifts.",
		left: 40,
		top: 198,
		fontSize: 10,
		width: 220,
	},
	{
		key: "6",
		str: "Further left column continuation line.",
		left: 40,
		top: 212,
		fontSize: 10,
		width: 220,
	},
	{ key: "7", str: "Introduction", left: 320, top: 160, fontSize: 12, width: 80, isBold: true },
	{ key: "8", str: "Right column first sentence starts", left: 320, top: 184, fontSize: 10, width: 220 },
	{ key: "9", str: "here and continues cleanly.", left: 320, top: 198, fontSize: 10, width: 220 },
	{ key: "10", str: "More right column context.", left: 320, top: 212, fontSize: 10, width: 220 },
	{
		key: "11",
		str: "Fig. 1 Chromatin landscape across phases.",
		left: 320,
		top: 520,
		fontSize: 9.5,
		width: 230,
	},
];

describe("T840a Fix 2 — PDF layout hierarchy, figure extraction & canvas hotspot hover sync", () => {
	it("extracts and merges image figure regions from pdf.js OperatorList", async () => {
		const mockPage = {
			getOperatorList: vi.fn(async () => ({
				fnArray: [
					OPS.save,
					OPS.transform,
					OPS.paintImageXObject,
					OPS.restore,
					OPS.save,
					OPS.transform,
					OPS.paintImageXObject,
					OPS.restore,
				],
				argsArray: [
					[],
					[220, 0, 0, 140, 60, 200],
					["img1"],
					[],
					[],
					[10, 0, 0, 10, 5, 5], // tiny icon -> filtered out
					["icon"],
					[],
				],
			})),
		} as unknown as PDFPageProxy;

		const regions = await extractPdfFigureRegions(mockPage, {
			width: 600,
			height: 800,
			transform: [1, 0, 0, -1, 0, 800],
		});
		expect(regions).toHaveLength(1);
		expect(regions[0]?.left).toBeCloseTo(0.1, 2);
		expect(regions[0]?.width).toBeCloseTo(220 / 600, 2);
	});

	it("classifies journal-meta, article-title, authors, section-heading, body, figure, and figure-caption in 2-col layout", () => {
		const spans = TWO_COL_SPANS;
		const figures = [
			{
				id: "p1-fig-0",
				bbox: { left: 0.52, top: 0.42, width: 0.4, height: 0.2 },
				imageDataUrl: "data:image/png;base64,AAAA",
			},
		];

		const blocks = buildPdfParallelBlocks(spans, figures, { width: 600, height: 800 }, 1);
		expect(blocks.map((b) => b.role)).toEqual([
			"journal-meta",
			"article-title",
			"authors",
			"section-heading",
			"body",
			"section-heading",
			"body",
			"figure",
			"figure-caption",
		]);
		expect(blocks[4]?.sourceText).toContain("Locust phase polyphenism involves rapid chromatin");
		expect(blocks[7]?.imageDataUrl).toBe("data:image/png;base64,AAAA");
	});
});

describe("T840a Fix 2 — LiteratureParallelView canvas hotspot hover sync", () => {
	it("renders PDF canvas hotspots on left, embedded figure & headings on right, and syncs hover both ways", async () => {
		const canvasRef = React.createRef<HTMLCanvasElement>();
		const blocks = buildPdfParallelBlocks(
			[
				{
					key: "1",
					str: "Genome Architecture of Silkworms",
					left: 40,
					top: 60,
					fontSize: 18,
					width: 380,
					isBold: true,
				},
				{ key: "2", str: "Abstract", left: 40, top: 130, fontSize: 12, width: 70, isBold: true },
				{
					key: "3",
					str: "We assemble a telomere-to-telomere genome.",
					left: 40,
					top: 155,
					fontSize: 10,
					width: 340,
				},
				{ key: "4", str: "Fig. 1 Synteny map.", left: 40, top: 500, fontSize: 9.5, width: 180 },
			],
			[
				{
					id: "p1-fig-0",
					bbox: { left: 0.1, top: 0.35, width: 0.8, height: 0.25 },
					imageDataUrl: "data:image/png;base64,BBBB",
				},
			],
			{ width: 600, height: 800 },
			1,
		);

		render(
			<LiteratureParallelView
				paperPath="/papers/silkworm.pdf"
				paperTitle="Silkworm Genome"
				pageLabel="p.1"
				blocks={blocks}
				pdfCanvasRef={canvasRef}
				pdfPageSize={{ width: 600, height: 800 }}
			/>,
		);

		expect(screen.getByTestId("lit-parallel-pdf-canvas")).toBeTruthy();
		expect(screen.getByTestId("lit-parallel-figure-3").getAttribute("src")).toBe(
			"data:image/png;base64,BBBB",
		);

		await waitFor(() =>
			expect(screen.getByTestId("lit-parallel-tgt-0").querySelector("h1")?.textContent).toBe(
				"译文：Genome Architecture of Silkworms",
			),
		);
		expect(screen.getByTestId("lit-parallel-tgt-1").querySelector("h2")?.textContent).toBe("译文：Abstract");

		// Hover left PDF hotspot -> right translated block highlights
		fireEvent.mouseEnter(screen.getByTestId("lit-parallel-src-2"));
		expect(screen.getByTestId("lit-parallel-src-2").dataset.syncedHover).toBe("true");
		expect(screen.getByTestId("lit-parallel-tgt-2").dataset.syncedHover).toBe("true");

		// Hover right figure card -> left PDF figure hotspot highlights
		fireEvent.mouseEnter(screen.getByTestId("lit-parallel-tgt-3"));
		expect(screen.getByTestId("lit-parallel-src-3").dataset.syncedHover).toBe("true");
		expect(screen.getByTestId("lit-parallel-tgt-3").dataset.syncedHover).toBe("true");
	});
});
