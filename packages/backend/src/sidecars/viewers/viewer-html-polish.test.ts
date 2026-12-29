import { expect, it } from "vitest";
import { auditHtmlAssetPolicy, generateCspNonce } from "../asset-policy";
import { renderViewerHtml } from "./viewer-html";

function extractInlineScript(html: string): string {
	const matches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gu)];
	const inline = matches.map((m) => m[1] ?? "").filter((s) => s.trim().length > 0);
	expect(inline).toHaveLength(1);
	return inline[0] ?? "";
}

type FakeNode = {
	tag: string;
	className: string;
	textContent: string;
	type?: string;
	value?: string;
	title?: string;
	disabled?: boolean;
	style: Record<string, string>;
	dataset: Record<string, string>;
	attrs: Record<string, string>;
	children: FakeNode[];
	listeners: Record<string, Array<(ev?: Record<string, unknown>) => void>>;
	appendChild: (c: FakeNode) => FakeNode;
	setAttribute: (k: string, v: string) => void;
	addEventListener: (ev: string, fn: (e?: Record<string, unknown>) => void) => void;
	click: () => void;
	scrollIntoView: () => void;
};

function makeNode(tag: string): FakeNode {
	let text = "";
	const node: FakeNode = {
		tag: tag.toLowerCase(),
		className: "",
		get textContent() {
			return text;
		},
		set textContent(v: string) {
			text = String(v);
			node.children.length = 0;
		},
		style: {},
		dataset: {},
		attrs: {},
		children: [],
		listeners: {},
		appendChild(c: FakeNode) {
			node.children.push(c);
			return c;
		},
		setAttribute(k: string, v: string) {
			node.attrs[k] = v;
		},
		addEventListener(ev: string, fn: (e?: Record<string, unknown>) => void) {
			node.listeners[ev] ??= [];
			node.listeners[ev].push(fn);
		},
		click() {
			for (const fn of node.listeners.click ?? []) fn({ stopPropagation: () => undefined });
		},
		scrollIntoView: () => undefined,
	};
	return node;
}

function findAll(root: FakeNode, pred: (n: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
	if (pred(root)) out.push(root);
	for (const c of root.children) findAll(c, pred, out);
	return out;
}

function makeFakeEnv(fetchImpl: (url: string, init?: { body?: string }) => Promise<unknown>) {
	const [root, titleEl, metaEl] = [makeNode("main"), makeNode("h1"), makeNode("span")];
	const document = {
		getElementById: (id: string) =>
			id === "app-root" ? root : id === "viewer-title" ? titleEl : id === "viewer-meta" ? metaEl : null,
		createElement: (tag: string) => makeNode(tag),
		createTextNode: (t: string) => Object.assign(makeNode("#text"), { textContent: t }),
	};
	const window = {
		__droneSidecarBridge: {
			getCsrfToken: () => "csrf-1",
			setCsrfToken: () => undefined,
			sendReview: () => undefined,
			exportCsv: () => undefined,
		},
	};
	const fetch = (url: string, init?: { body?: string }) =>
		Promise.resolve({ ok: true, status: 200, json: () => fetchImpl(url, init) });
	return { root, titleEl, metaEl, document, window, fetch };
}

async function flushMicrotasks() {
	for (let i = 0; i < 8; i++) await Promise.resolve();
}

function runInlineViewer(html: string, env: ReturnType<typeof makeFakeEnv>, eventSourceCtor?: unknown) {
	const script = extractInlineScript(html);
	new Function("document", "window", "fetch", "EventSource", script)(
		env.document,
		env.window,
		env.fetch,
		eventSourceCtor,
	);
}

function makeCitationsFixture() {
	return {
		empty: false,
		revision: 1,
		title: "Citations Audit",
		activeTab: "BIBLIOGRAPHY",
		manuscriptPath: "manuscript.pdf",
		summary: { total: 2, supported: 1, partial: 0, contradicted: 0, unverified: 1 },
		reviewed: { references: {}, attributedClaims: {} },
		references: [
			{
				key: "ref-1",
				title: "Verified With PDF",
				authors: "Abramson J",
				verificationStatus: "CORRECT",
				status: "verified",
				pdfAvailable: true,
				discrepancies: [],
			},
			{
				key: "ref-2",
				title: "Verified Metadata Only",
				verificationStatus: "CORRECT",
				status: "verified",
				pdfAvailable: false,
				discrepancies: [],
			},
			{
				key: "ref-3",
				title: "Missing Fulltext Paper",
				verificationStatus: "MAJOR_INCONSISTENCY",
				status: "missing",
				pdfAvailable: false,
				discrepancies: ["Missing PDF"],
			},
		],
		claims: [
			{
				id: "c1",
				citationKey: "ref-1",
				claimText: "AlphaFold 3 predicts biomolecular structures.",
				snippet: "AlphaFold 3 predicts biomolecular structures [1].",
				verdict: "supported",
				locator: "p.1",
				page: 1,
			},
		],
		pages: [{ page: 1, text: "Intro. AlphaFold 3 predicts biomolecular structures [1]. End." }],
	};
}

function makeDatasetFixture() {
	return {
		empty: false,
		revision: 1,
		totalRowCount: 6,
		title: "Variant Impact Dataset",
		columns: ["gene", "avi_score"],
		columnLabels: { gene: "Gene", avi_score: "AVI Score" },
		progress: { completed: 6, total: 3, revision: 1, status: "ready", runId: "r1", live: null },
		run: { status: "ready", revision: 1 },
		rows: [
			{ id: "row-1", values: { gene: "BRCA1", avi_score: 0.94 }, sourceLink: "p1.pdf", flags: [] },
			{ id: "row-2", values: { gene: "TP53", avi_score: 0.87 }, sourceLink: "p2.pdf", flags: [] },
			{ id: "row-3", values: { gene: "EGFR", avi_score: 0.72 }, sourceLink: "p3.pdf", flags: [] },
		],
	};
}

it("Citations HTML polish: hides file input, conditional upload, Chinese tabs, [1] badges, -/100%/+ zoom", async () => {
	const html = renderViewerHtml({
		viewId: "citations",
		instanceId: "inst-cit-polish",
		nonce: generateCspNonce(),
		csrfToken: "tok",
	});
	expect(auditHtmlAssetPolicy(html)).toEqual([]);
	expect(html).toContain(".cit-file-hidden{display:none}");
	expect(html).not.toContain("参考文献核验 · BIBLIOGRAPHY");
	expect(html).not.toContain("论断与证据 · CLAIMS");
	expect(html).not.toContain("'A-'");
	expect(html).not.toContain("'A+'");

	const env = makeFakeEnv(async (url) =>
		url === "/api/state" ? makeCitationsFixture() : { ok: true, data: {} },
	);
	runInlineViewer(html, env);
	await flushMicrotasks();

	const tabs = findAll(env.root, (n) => n.attrs.role === "tab");
	expect(tabs.map((t) => t.textContent)).toEqual(["参考文献核验", "论断与证据"]);
	expect(findAll(env.root, (n) => n.className === "cit-ref-idx").map((b) => b.textContent)).toEqual([
		"[1]",
		"[2]",
		"[3]",
	]);
	const fileInputs = findAll(env.root, (n) => n.tag === "input" && n.type === "file");
	const uploadBtns = findAll(env.root, (n) => n.className.includes("cit-upload-btn"));
	expect(fileInputs).toHaveLength(1);
	expect(fileInputs[0]?.className).toBe("cit-file-hidden");
	expect(uploadBtns.map((b) => b.textContent)).toEqual(["上传 PDF"]);
	const zoomBtns = findAll(env.root, (n) => n.className === "cit-zoom-group")[0]?.children ?? [];
	expect(zoomBtns.map((b) => b.textContent)).toEqual(["-", "100%", "+"]);
});

it("Citations HTML polish: CLAIMS tab switches to manuscript evidence highlight with [1] badge", async () => {
	const html = renderViewerHtml({
		viewId: "citations",
		instanceId: "inst-cit-claims",
		nonce: generateCspNonce(),
		csrfToken: "tok",
	});
	const env = makeFakeEnv(async (url, init) => {
		if (url === "/api/state") return makeCitationsFixture();
		const body = JSON.parse(init?.body ?? "{}") as { action?: string };
		if (body.action === "resolve_pdf") return { ok: true, data: { available: false } };
		return { ok: true, data: {} };
	});
	runInlineViewer(html, env);
	await flushMicrotasks();

	const claimsTab = findAll(env.root, (n) => n.attrs.role === "tab" && n.dataset.tab === "CLAIMS")[0];
	claimsTab?.click();
	await flushMicrotasks();

	const claimIdx = findAll(env.root, (n) => n.className === "cit-ref-idx");
	expect(claimIdx.map((n) => n.textContent)).toEqual(["[1]"]);
	const marks = findAll(env.root, (n) => n.tag === "mark" && n.className === "ev-mark");
	expect(marks).toHaveLength(1);
	expect(marks[0]?.textContent).toContain("AlphaFold 3 predicts");
	expect(html).toContain("findPdfClaimBoxes");
	expect(html).toContain("cit-evidence-strip");
});

it("Dataset HTML polish: borderless table, ghost actions, meta format, numeric alignment, hidden empty status, cell selection", async () => {
	const html = renderViewerHtml({
		viewId: "dataset",
		instanceId: "inst-ds-polish",
		nonce: generateCspNonce(),
		csrfToken: "tok",
	});
	expect(auditHtmlAssetPolicy(html)).toEqual([]);
	expect(html).not.toContain("导出安全 CSV");
	expect(html).toContain(".ds-num{font-variant-numeric:tabular-nums;text-align:right}");
	expect(html).toContain("td.ds-cell-selected");

	const env = makeFakeEnv(async (url, init) => {
		if (url === "/api/state") return makeDatasetFixture();
		const body = JSON.parse(init?.body ?? "{}") as { rowId?: string; field?: string };
		return {
			ok: true,
			data: {
				rowId: body.rowId,
				field: body.field,
				value: 0.94,
				kind: "text",
				verified: true,
				filePath: "p1.pdf",
				locator: "p.3",
				targetText: "BRCA1 AVI Score = 0.94",
			},
		};
	});
	runInlineViewer(html, env);
	await flushMicrotasks();

	expect(env.metaEl.textContent).toBe("版本 1 · 6 条记录 · 3 篇文献");
	const ths = findAll(env.root, (n) => n.tag === "th");
	expect(ths.map((t) => t.textContent || t.children[0]?.textContent)).toEqual(["Gene", "AVI Score", "操作"]);
	expect(ths[1]?.className).toContain("ds-num");
	const rowBtns = findAll(env.root, (n) => n.className === "ds-row-actions")[0]?.children ?? [];
	expect(rowBtns.map((b) => b.textContent)).toEqual(["溯源", "修订", "← 带回讨论"]);
	expect(rowBtns.every((b) => b.className.includes("ds-ghost-btn"))).toBe(true);

	const scoreCell = findAll(env.root, (n) => n.tag === "td" && n.textContent === "0.94")[0];
	expect(scoreCell?.className).toContain("ds-num");
	scoreCell?.click();
	await flushMicrotasks();

	const selected = findAll(env.root, (n) => n.tag === "td" && n.className.includes("ds-cell-selected"));
	expect(selected).toHaveLength(1);
	expect(selected[0]?.textContent).toBe("0.94");
	expect(findAll(env.root, (n) => n.className === "ds-prov-card")).toHaveLength(1);
});

it("B1 regression: resets onlyAttention filter when last attention flag is cleared on refresh", async () => {
	const html = renderViewerHtml({
		viewId: "dataset",
		instanceId: "inst-b1",
		nonce: generateCspNonce(),
		csrfToken: "tok",
	});
	let cleared = false;
	const esHandlers: Array<() => void> = [];
	function FakeES(this: { onmessage?: () => void }) {
		esHandlers.push(() => this.onmessage?.());
	}
	const env = makeFakeEnv(async () => {
		const fx = makeDatasetFixture();
		return {
			...fx,
			rows: fx.rows.map((r, i) => ({ ...r, flags: !cleared && i === 0 ? ["unit_conflict"] : [] })),
		};
	});
	runInlineViewer(html, env, FakeES);
	await flushMicrotasks();

	const attnBtn = findAll(env.root, (n) => n.tag === "button" && n.textContent === "仅看冲突 / 待审")[0];
	attnBtn?.click();
	expect(findAll(env.root, (n) => n.tag === "tbody")[0]?.children).toHaveLength(1);
	expect(attnBtn?.textContent).toBe("显示全部行");

	cleared = true;
	esHandlers[0]?.();
	await flushMicrotasks();

	expect(attnBtn?.style.display).toBe("none");
	expect(attnBtn?.textContent).toBe("仅看冲突 / 待审");
	expect(findAll(env.root, (n) => n.tag === "tbody")[0]?.children).toHaveLength(3);
});

it("B2 & B3 regression: clamps/resets PDF activePage, filters degenerate boxes, resets file input, handles FileReader error", async () => {
	const html = renderViewerHtml({
		viewId: "citations",
		instanceId: "inst-b23",
		nonce: generateCspNonce(),
		csrfToken: "tok",
	});
	expect(html).toContain("if(kind==='reference')activePage=1;");
	expect(html).toContain("activePage=Math.max(1,Math.min(activePage,tot));");
	expect(html).toContain("inp.value='';");
	expect(html).toContain("reader.onerror=");
	expect(html).not.toContain("convertToViewportRectangle");
	expect(html).toContain("convertToViewportPoint");
	expect(html).toContain("block:'nearest'");

	const script = extractInlineScript(html);
	const boxFns = new Function(
		"el",
		"state",
		"formatRefNum",
		`${script.slice(script.indexOf("function paintBoxes"), script.indexOf("function renderPdfCanvasPane"))}\n${script.slice(script.indexOf("function findPdfClaimBoxes"), script.indexOf("function ensureShell"))}\nreturn { paintBoxes, findPdfClaimBoxes };`,
	)(
		(tag: string, cls?: string) => Object.assign(makeNode(tag), { className: cls ?? "" }),
		{ references: [] },
		() => "[1]",
	) as {
		paintBoxes: (layer: FakeNode, list: unknown[]) => FakeNode | null;
		findPdfClaimBoxes: (items: unknown[], vp: unknown, claim: unknown) => number[][];
	};

	const layer = makeNode("div");
	boxFns.paintBoxes(layer, [
		[-0.2, -0.1, 1.4, 1.2],
		[0.6, 0.2, 0.4, 0.5],
		[0.2, 0.3, 0.2, 0.6],
		[Number.NaN, 0, 1, 1],
		[0, 0, Number.POSITIVE_INFINITY, 1],
	]);
	expect(layer.children).toHaveLength(1);
	expect(layer.children[0]?.style).toEqual({ left: "0%", top: "0%", width: "100%", height: "100%" });

	const items = [{ str: "AlphaFold 3", transform: [1, 0, 0, 1, 10, 20], width: 50, height: 10 }];
	const claim = { claimText: "AlphaFold 3" };
	const runBoxes = (w: number, mapPt: (x: number, y: number) => [number, number]) =>
		boxFns.findPdfClaimBoxes(items, { width: w, height: 100, convertToViewportPoint: mapPt }, claim);
	expect(runBoxes(0, (x, y) => [x, 100 - y])).toEqual([]);
	const normal = runBoxes(100, (x, y) => [x, 100 - y]);
	expect(normal).toHaveLength(1);
	expect(normal[0]?.[0]).toBeCloseTo(0.1, 4);
	expect(normal[0]?.[2]).toBeCloseTo(0.6, 4);
	expect(normal[0]?.[1]).toBeLessThan(normal[0]?.[3] ?? 0);
	const rotated = runBoxes(100, (x, y) => [y, x]);
	expect(rotated).toHaveLength(1);
	expect(rotated[0]?.[0]).toBeLessThan(rotated[0]?.[2] ?? 0);
	const clamped = runBoxes(100, (x, y) => [x - 20, y]);
	expect(clamped[0]?.[0]).toBe(0);
	expect(clamped[0]?.[2]).toBeCloseTo(0.4, 4);
	expect(runBoxes(100, (x, y) => [x + 200, y])).toEqual([]);
});
