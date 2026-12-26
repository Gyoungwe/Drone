import { expect, it } from "vitest";
import { assertSafeNativePayload, buildNativeFallbackSvg } from "./slides-svg-builders";
import {
	diffSlideSvgElements,
	ensureStableElementIds,
	inspectSlideSvg,
	patchSlideSvg,
} from "./slides-svg-patch";

const SAMPLE_SVG = [
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" data-pptx-page-role="content">',
	"  <!-- KEEP_THIS_COMMENT_EXACTLY -->",
	'  <defs><linearGradient id="bgGrad"><stop offset="0%" stop-color="#fff"/><stop offset="100%" stop-color="#eee"/></linearGradient></defs>',
	'  <metadata id="deck-meta">{"keep":true}</metadata>',
	'  <rect x="0" y="0" width="1280" height="720" fill="url(#bgGrad)"/>',
	'  <text id="hero-title" x="80" y="100" font-size="36" fill="#1E293B"><tspan x="80" dy="0">Line One</tspan><tspan x="80" dy="44">Line Two</tspan></text>',
	'  <path d="M10 10 L100 100" stroke="#334155"/>',
	"</svg>",
].join("\n");

it("preserves untouched defs, metadata, and comments byte-for-byte while assigning stable IDs", () => {
	const stabilized = ensureStableElementIds(SAMPLE_SVG);
	expect(stabilized.changed).toBe(true);
	expect(stabilized.svg).toContain("<!-- KEEP_THIS_COMMENT_EXACTLY -->");
	expect(stabilized.svg).toContain(
		'<defs><linearGradient id="bgGrad"><stop offset="0%" stop-color="#fff"/><stop offset="100%" stop-color="#eee"/></linearGradient></defs>',
	);
	expect(stabilized.svg).toContain('<metadata id="deck-meta">{"keep":true}</metadata>');
	expect(stabilized.svg).toContain('id="hero-title"');
	expect(stabilized.svg).toContain('id="el_r01"');
	expect(stabilized.svg).toContain('id="el_p01"');

	// Idempotent on second pass
	const second = ensureStableElementIds(stabilized.svg);
	expect(second.changed).toBe(false);
	expect(second.svg).toBe(stabilized.svg);

	const inspected = inspectSlideSvg(stabilized.svg);
	expect(inspected.pageRole).toBe("content");
	expect(inspected.viewBox).toEqual({ x: 0, y: 0, w: 1280, h: 720 });
	expect(inspected.elements.map((e) => [e.id, e.kind, e.pptxTier])).toEqual([
		["el_r01", "shape", 1],
		["hero-title", "text", 1],
		["el_p01", "path", 2],
	]);
});

it("applies all 7 SlideElementOps deterministically including native table, chart, and formula", () => {
	const res = patchSlideSvg(SAMPLE_SVG, [
		{ op: "update_text", elementId: "hero-title", text: "Updated 1\nUpdated 2" },
		{ op: "transform", elementId: "hero-title", dx: 20, dy: 10 },
		{ op: "update_style", elementId: "hero-title", fill: "#0F172A", fontSize: 42 },
		{ op: "set_semantic_role", elementId: "el_r01", role: "background" },
		{
			op: "insert",
			kind: "table",
			elementId: "tbl-summary",
			bbox: { x: 80, y: 200, w: 500, h: 180 },
			nativeJson: {
				columns: ["Metric", "Value"],
				rows: [["Accuracy", "98.4%"]],
			},
		},
		{
			op: "insert",
			kind: "chart",
			elementId: "cht-bar",
			bbox: { x: 640, y: 200, w: 520, h: 280 },
			nativeJson: {
				type: "column",
				title: "Benchmarks",
				categories: ["A", "B"],
				series: [{ name: "S1", values: [12, 19] }],
			},
		},
		{
			op: "insert",
			kind: "formula",
			elementId: "eq-main",
			bbox: { x: 80, y: 440, w: 480, h: 100 },
			nativeJson: {
				latex: "\\frac{a+b}{c}",
				display: "block",
				font_size: 36,
				color: "#173B57",
				align: "center",
			},
		},
		{
			op: "update_native_payload",
			elementId: "eq-main",
			kind: "formula",
			nativeJson: { latex: "E = mc^2", display: "block", font_size: 40, color: "#173B57", align: "center" },
		},
		{ op: "delete", elementId: "el_p01" },
	]);

	expect(res.svg).toContain("<!-- KEEP_THIS_COMMENT_EXACTLY -->");
	expect(res.svg).toContain('<tspan x="80" dy="0">Updated 1</tspan><tspan x="80" dy="44">Updated 2</tspan>');
	expect(res.svg).toContain('x="100"');
	expect(res.svg).toContain('y="110"');
	expect(res.svg).toContain('fill="#0F172A"');
	expect(res.svg).toContain('font-size="42"');
	expect(res.svg).toContain('data-pptx-role="background"');
	expect(res.svg).toContain('data-pptx-replace-with="table" data-pptx-native-authority="json"');
	expect(res.svg).toContain('data-pptx-replace-with="chart" data-pptx-native-authority="json"');
	expect(res.svg).toContain('data-pptx-replace-with="formula" data-pptx-x="80"');
	expect(res.svg).toContain("E = mc^2");
	expect(res.svg).not.toContain('id="el_p01"');

	const diffs = diffSlideSvgElements(ensureStableElementIds(SAMPLE_SVG).svg, res.svg);
	expect(diffs.some((d) => d.id === "hero-title" && d.change === "text")).toBe(true);
	expect(diffs.some((d) => d.id === "el_p01" && d.change === "removed")).toBe(true);
	expect(diffs.some((d) => d.id === "tbl-summary" && d.change === "added")).toBe(true);
});

it("fails closed on forbidden SVG tags, event handlers, dangerous URIs, and Tier 3 3D charts, and warns on viewBox overflow", () => {
	expect(() =>
		patchSlideSvg('<svg><script>alert(1)</script><text id="t1">Hi</text></svg>', [
			{ op: "update_text", elementId: "t1", text: "New" },
		]),
	).toThrow(/forbidden tag/i);

	expect(() =>
		patchSlideSvg('<svg><foreignObject><div/></foreignObject><text id="t1">Hi</text></svg>', [
			{ op: "update_text", elementId: "t1", text: "New" },
		]),
	).toThrow(/forbidden tag/i);

	expect(() =>
		patchSlideSvg('<svg><rect id="r1" onclick="evil()"/></svg>', [
			{ op: "update_style", elementId: "r1", fill: "#fff" },
		]),
	).toThrow(/event handler/i);

	expect(() =>
		patchSlideSvg(SAMPLE_SVG, [
			{
				op: "insert",
				kind: "image",
				bbox: { x: 10, y: 10, w: 100, h: 100 },
				props: { href: "javascript:alert(1)" },
			},
		]),
	).toThrow(/Disallowed/i);

	expect(() =>
		patchSlideSvg(SAMPLE_SVG, [
			{
				op: "insert",
				kind: "chart",
				bbox: { x: 10, y: 10, w: 300, h: 200 },
				nativeJson: { type: "column3d", categories: ["A"], series: [{ name: "S", values: [1] }] },
			},
		]),
	).toThrow(/not supported/i);

	const overflow = patchSlideSvg(SAMPLE_SVG, [
		{ op: "insert", kind: "shape", elementId: "oob-rect", bbox: { x: 1200, y: 650, w: 300, h: 200 } },
	]);
	expect(overflow.warnings.some((w) => w.includes("oob-rect") && w.includes("viewBox"))).toBe(true);
});

it("P1-3, P2-3, P3-2: blocks namespaced forbidden tags, entity-encoded URIs, vbscript, non-finite numbers, and non-editable container deletes", async () => {
	const { classifyElementTier, escapeXmlAttr } = await import("./slides-svg-xml");
	expect(classifyElementTier("svg:script")).toBe(3);
	expect(classifyElementTier("svg:foreignObject")).toBe(3);
	expect(escapeXmlAttr("a'b\"c")).toBe("a&apos;b&quot;c");

	expect(() =>
		patchSlideSvg(
			'<svg xmlns:svg="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script><text id="t1">Hi</text></svg>',
			[{ op: "update_text", elementId: "t1", text: "New" }],
		),
	).toThrow(/forbidden tag/i);

	expect(() =>
		patchSlideSvg(
			'<svg xmlns:svg="http://www.w3.org/2000/svg"><svg:foreignObject><div/></svg:foreignObject><text id="t1">Hi</text></svg>',
			[{ op: "update_text", elementId: "t1", text: "New" }],
		),
	).toThrow(/forbidden tag/i);

	expect(() =>
		patchSlideSvg('<svg><a xlink:href="&#x6a;avascript:alert(1)"><text id="t1">x</text></a></svg>', [
			{ op: "update_text", elementId: "t1", text: "New" },
		]),
	).toThrow(/forbidden URI|Disallowed/i);

	expect(() =>
		patchSlideSvg('<svg><a href="vbscript:msgbox(1)"><text id="t1">x</text></a></svg>', [
			{ op: "update_text", elementId: "t1", text: "New" },
		]),
	).toThrow(/forbidden URI|Disallowed/i);

	// P2-3: non-finite numeric attributes rejected
	expect(() =>
		patchSlideSvg(SAMPLE_SVG, [
			{
				op: "update_text",
				elementId: "hero-title",
				text: "x",
				runs: [{ text: "x", fontSize: Number.NaN }],
			},
		]),
	).toThrow(/finite number/i);

	// P3-2: nodeIndexPath cannot target or delete <defs> / <metadata>
	expect(() => patchSlideSvg(SAMPLE_SVG, [{ op: "delete", elementId: "svg/0" }])).toThrow(
		/Element not found/i,
	);
});

it("P0-1 & P0-2: validates ppt-master v8.2.0 table and chart contracts", () => {
	expect(() =>
		assertSafeNativePayload("table", {
			schema: "ppt-master.semantic-table.v2",
			hasHeader: true,
			columns: ["Gene", "Value"],
			rows: [["TP53", "2.4"]],
		}),
	).toThrow(/unsupported field\(s\): hasHeader/i);

	expect(() =>
		assertSafeNativePayload("table", {
			headers: ["Gene", "Value"],
			rows: [["TP53", "2.4"]],
		}),
	).toThrow(/unsupported field\(s\): headers/i);

	expect(() =>
		assertSafeNativePayload("table", {
			schema: "ppt-master.semantic-table.v2",
			columns: ["Gene", "Fold Change"],
			rows: [
				["TP53", "2.4x"],
				["BRCA1", "1.8x"],
			],
		}),
	).not.toThrow();

	expect(() =>
		assertSafeNativePayload("table", {
			schema: "ppt-master.semantic-table.v2",
			header_rows: 0,
			rows: [
				["Alpha", "10"],
				["Beta", "20"],
			],
		}),
	).not.toThrow();

	for (const badType of ["clustered_column", "stacked_column", "stacked_bar", "column3d"]) {
		expect(() =>
			assertSafeNativePayload("chart", {
				type: badType,
				categories: ["A", "B"],
				series: [{ name: "S1", values: [1, 2] }],
			}),
		).toThrow(/not supported/i);
	}

	expect(() =>
		assertSafeNativePayload("chart", {
			type: "column",
			grouping: "clustered",
			categories: ["Ctrl", "Treat"],
			series: [{ name: "Cohort A", values: [12, 26] }],
		}),
	).not.toThrow();
});

it("P0-1 & P0-2: buildNativeFallbackSvg renders table cells and chart bar/line geometry", () => {
	const tableSvg = buildNativeFallbackSvg(
		"table",
		{ x: 40, y: 80, w: 500, h: 180 },
		{
			schema: "ppt-master.semantic-table.v2",
			columns: ["Gene", "Fold Change"],
			rows: [
				["TP53", "2.4x"],
				["BRCA1", "1.8x"],
			],
		},
	);
	expect(tableSvg).toContain("Gene");
	expect(tableSvg).toContain("TP53");
	expect(tableSvg).toContain("BRCA1");
	expect(tableSvg).not.toContain("Col 1");

	const headlessTableSvg = buildNativeFallbackSvg(
		"table",
		{ x: 40, y: 80, w: 500, h: 140 },
		{
			schema: "ppt-master.semantic-table.v2",
			header_rows: 0,
			rows: [["RowOne", "42"]],
		},
	);
	expect(headlessTableSvg).toContain("RowOne");
	expect(headlessTableSvg).not.toContain('fill="#1E3A5F"');

	const colChartSvg = buildNativeFallbackSvg(
		"chart",
		{ x: 600, y: 80, w: 520, h: 280 },
		{
			type: "column",
			grouping: "clustered",
			title: "Expression <A&B>",
			categories: ["Ctrl", "Treat"],
			series: [{ name: "Cohort A", values: [14, 28] }],
		},
	);
	expect(colChartSvg).toContain("Expression &lt;A&amp;B&gt;");
	expect(colChartSvg).toContain("<line ");
	expect(colChartSvg).toContain('fill="#2563EB"');
	expect(colChartSvg).toContain("Ctrl");
	expect(colChartSvg).not.toContain("<script");

	const lineChartSvg = buildNativeFallbackSvg(
		"chart",
		{ x: 600, y: 80, w: 520, h: 280 },
		{
			type: "line",
			title: "Trend",
			categories: ["T0", "T1", "T2"],
			series: [{ name: "Rate", values: [5, 12, 18] }],
		},
	);
	expect(lineChartSvg).toContain("<polyline ");
	expect(lineChartSvg).toContain("<circle ");
});
