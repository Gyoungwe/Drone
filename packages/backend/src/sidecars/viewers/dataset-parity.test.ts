import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, expect, it } from "vitest";
import { CuratedDatasetViewerEngine } from "./dataset";
import { buildDatasetLivePipeline } from "./dataset-live-pipeline";
import { dispatchDatasetMcpTool } from "./viewer-mcp";

const tmpDirs: string[] = [];
function makeWorkspace(): string {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "drone-dataset-parity-"));
	tmpDirs.push(dir);
	return dir;
}

function makeEngine(root: string, id: string): CuratedDatasetViewerEngine {
	return new CuratedDatasetViewerEngine({
		instanceId: id,
		pluginKey: "builtin:compute",
		viewId: "dataset",
		projectCwd: root,
	});
}

function writeDiskDatasetFixtures(root: string) {
	fs.writeFileSync(
		path.join(root, "primary.json"),
		JSON.stringify({
			status: "OK",
			answer: [
				{
					gene: "BRCA1",
					ic50_nm: 12.5,
					species: "Human",
					provenance: {
						target_text: "BRCA1 IC50 was 12.5 nM",
						page_number: 4,
						file_path: "papers/p1.pdf",
						fields: { gene: { page: 4 }, ic50_nm: { page: 4 } },
					},
				},
				{
					gene: "TP53",
					ic50_nm: 45,
					species: "Mouse",
					provenance: {
						target_text: "TP53 measured at 45 nM",
						table_locator: { sheet_name: "TableS1", row_index: 7, cell_coordinates: "B7" },
						file_path: "papers/p2.pdf",
					},
				},
			],
		}),
	);
	fs.writeFileSync(
		path.join(root, "secondary.json"),
		JSON.stringify([{ gene: "EGFR", ic50_nm: 3.2, species: "Human" }]),
	);
	fs.writeFileSync(
		path.join(root, "schema.json"),
		JSON.stringify({
			type: "object",
			properties: {
				gene: { type: "string", title: "Gene Symbol" },
				ic50_nm: { type: "number", title: "IC50 (nM)" },
				species: { type: "string", title: "Organism" },
				provenance: { type: "object", title: "Should Stay Hidden" },
			},
		}),
	);
	fs.writeFileSync(
		path.join(root, "paper_ids.txt"),
		"# header\n10.1000/abc.1\n10.1000_ABC_1\nPMC12345\n\nPMC67890\n",
	);
}

afterEach(() => {
	while (tmpDirs.length) {
		const d = tmpDirs.pop();
		if (d) fs.rmSync(d, { recursive: true, force: true });
	}
});

it("loads Shape A/B disk files, multi-table dataFiles, schemaFile labels, inputsFile dedup, and hides provenance", () => {
	const root = makeWorkspace();
	writeDiskDatasetFixtures(root);
	const engine = makeEngine(root, "ds-1");

	const opened = dispatchDatasetMcpTool(engine, "open_run", {
		dataFile: "primary.json",
		dataFiles: ["secondary.json", "not_ready_yet.json"],
		inputsFile: "paper_ids.txt",
		schemaFile: "schema.json",
		status: "running",
		message: "Extracting batch 1",
	});
	expect(opened.ok).toBe(true);
	const st = engine.getState();
	expect(st.columns).toEqual(["gene", "ic50_nm", "species"]);
	expect(st.columnLabels).toEqual({ gene: "Gene Symbol", ic50_nm: "IC50 (nM)", species: "Organism" });
	expect(st.rows[0]).toMatchObject({
		evidenceQuote: "BRCA1 IC50 was 12.5 nM",
		locator: "p.4",
		sourceLink: "papers/p1.pdf",
	});
	expect(st.rows[1]?.locator).toBe("TableS1:7");
	expect(st.run).toMatchObject({
		status: "running",
		activeDataFile: "primary.json",
		resultStatus: "OK",
		message: "Extracting batch 1",
	});
	expect(st.progress.live?.papersTotal).toBe(3);

	expect(dispatchDatasetMcpTool(engine, "update_run", { activeDataFile: "secondary.json" }).ok).toBe(true);
	expect(engine.getState().rows.map((r) => r.values.gene)).toEqual(["EGFR"]);

	expect(dispatchDatasetMcpTool(engine, "update_run", { activeDataFile: "not_ready_yet.json" }).ok).toBe(
		true,
	);
	expect(engine.getState().run?.warnings).toContain("not found yet: not_ready_yet.json");
});

it("supports AG update_run without expectedRevision, reload:true, null clearing, status message reset, and revision lock", () => {
	const root = makeWorkspace();
	const dataPath = path.join(root, "curated.json");
	fs.writeFileSync(
		dataPath,
		JSON.stringify({ status: "INSUFFICIENT_SOURCE_DOCUMENTS", answer: [{ gene: "A", n: 1 }] }),
	);
	const engine = makeEngine(root, "ds-2");
	engine.openRun({ dataFile: "curated.json", status: "running", message: "Initial banner" });
	expect(engine.getState().run?.resultStatus).toBe("INSUFFICIENT_SOURCE_DOCUMENTS");

	fs.writeFileSync(
		dataPath,
		JSON.stringify([
			{ gene: "A", n: 1 },
			{ gene: "B", n: 2 },
		]),
	);
	expect(dispatchDatasetMcpTool(engine, "update_run", { reload: true }).ok).toBe(true);
	expect(engine.getState()).toMatchObject({ revision: 2, totalRowCount: 2 });

	expect(dispatchDatasetMcpTool(engine, "update_run", { status: "ready" }).ok).toBe(true);
	expect(engine.getState().run).toMatchObject({ status: "ready", message: undefined });
	expect(dispatchDatasetMcpTool(engine, "update_run", { status: null }).ok).toBe(false);

	dispatchDatasetMcpTool(engine, "update_run", { message: "Temp" });
	dispatchDatasetMcpTool(engine, "update_run", { message: null, schemaFile: null, dataFiles: null });
	expect(engine.getState().run?.message).toBeUndefined();

	const conflict = dispatchDatasetMcpTool(engine, "update_run", { expectedRevision: 1, message: "stale" });
	expect(conflict.ok).toBe(false);
	expect(conflict.errorCode).toBe("REVISION_CONFLICT");
});

it("supports AG set_view (multi-sort, substring/enum/range filters, hiddenColumns, columnOrder, pageSize) + legacy aliases", () => {
	const engine = makeEngine(makeWorkspace(), "ds-3");
	dispatchDatasetMcpTool(engine, "dataset_open_run", {
		runId: "view-test",
		columns: ["group", "score", "name"],
		rows: [
			{ id: "1", values: { group: "A", score: 20, name: "alpha-high" } },
			{ id: "2", values: { group: "A", score: 5, name: "alpha-low" } },
			{ id: "3", values: { group: "B", score: 15, name: "beta-mid" } },
			{ id: "4", values: { group: "C", score: 50, name: "gamma-top" } },
		],
	});
	const res = dispatchDatasetMcpTool(engine, "dataset_set_view", {
		sorting: [
			{ id: "group", desc: false },
			{ id: "score", desc: true },
		],
		columnFilters: [
			{ id: "group", value: ["A", "B"] },
			{ id: "score", value: [10, null] },
			{ id: "name", value: "-" },
		],
		hiddenColumns: ["group"],
		columnOrder: ["name", "score", "group"],
		pageSize: 100,
	});
	expect(res.ok).toBe(true);
	expect(engine.getState().rows.map((r) => r.id)).toEqual(["1", "3"]);
	expect(engine.getState().view.pageSize).toBe(100);

	dispatchDatasetMcpTool(engine, "set_view", { columnFilters: [{ id: "score", value: [null, 15] }] });
	expect(engine.getState().rows.map((r) => r.id)).toEqual(["2", "3"]);
	expect(engine.exportCsv().split("\n")[0]).toBe("name,score");
});

it("builds 4-stage Live Pipeline from workspace files", () => {
	const root = makeWorkspace();
	fs.writeFileSync(path.join(root, "paper_ids.txt"), "PMC1\nPMC2\nPMC3\n");
	fs.mkdirSync(path.join(root, "data", "downloads", "PMC1"), { recursive: true });
	fs.writeFileSync(path.join(root, "data", "downloads", "PMC1", "fulltext.pdf"), "%PDF-1.4\n");
	fs.mkdirSync(path.join(root, "data", "downloads", "PMC2"), { recursive: true });
	fs.writeFileSync(path.join(root, "data", "downloads", "PMC2", "article.xml"), "<xml/>");
	fs.mkdirSync(path.join(root, "curation_outputs"), { recursive: true });
	fs.writeFileSync(path.join(root, "curation_outputs", "PMC1.json"), "{}");

	const working = buildDatasetLivePipeline({
		scope: { projectCwd: root },
		revision: 3,
		agStatus: "running",
		startedAt: "2026-12-29T11:55:00Z",
		lastAgentUpdateAt: "2026-12-29T11:59:00Z",
		paperIds: [],
		rowCount: 1,
		cells: [3, 4],
		dataMtime: null,
		nowMs: Date.parse("2026-12-29T12:00:00Z"),
	});
	expect(working.chip).toBe("Working");
	expect(working.stages.map((st) => [st.name, st.status, st.done, st.total])).toEqual([
		["Search", "complete", null, null],
		["Retrieve", "complete", 2, 3],
		["Extract", "complete", 1, 3],
		["Validate", "running", 75, 100],
	]);
	expect(working.counts).toMatchObject({
		papersTotal: 3,
		retrievedPapers: 2,
		extractedPapers: 1,
		verifiedPercent: 75,
	});
});

it("detects stalled, error, and idle live states and resets live to null on clear_run", () => {
	const now = Date.parse("2026-12-29T12:00:00Z");
	const stalled = buildDatasetLivePipeline({
		scope: { projectCwd: makeWorkspace() },
		revision: 1,
		agStatus: "running",
		startedAt: "2026-12-29T10:00:00Z",
		lastAgentUpdateAt: "2026-12-29T10:00:00Z",
		paperIds: ["P1"],
		rowCount: 0,
		cells: [0, 0],
		dataMtime: null,
		nowMs: now,
	});
	expect(stalled).toMatchObject({ status: "stalled", chip: "Stalled" });

	const errored = buildDatasetLivePipeline({
		scope: { projectCwd: makeWorkspace() },
		revision: 2,
		agStatus: "error",
		startedAt: "2026-12-29T11:59:00Z",
		lastAgentUpdateAt: "2026-12-29T11:59:00Z",
		paperIds: ["P1"],
		rowCount: 0,
		cells: [0, 0],
		dataMtime: null,
		nowMs: now,
	});
	expect(errored.chip).toBe("Error");
	expect(errored.stages.some((st) => st.status === "error")).toBe(true);

	const root = makeWorkspace();
	fs.writeFileSync(path.join(root, "paper_ids.txt"), "PMC1\n");
	const engine = makeEngine(root, "ds-live");
	engine.openRun({ inputsFile: "paper_ids.txt", status: "idle" });
	expect(engine.getProgress().live?.chip).toBe("Agent idle");
	dispatchDatasetMcpTool(engine, "dataset_clear_run");
	expect(engine.getProgress().live).toBeNull();
});

it("blocks symlink escape, traversal, and prototype pollution in dataset disk files", () => {
	const root = makeWorkspace();
	const outside = makeWorkspace();
	fs.writeFileSync(path.join(outside, "leak.json"), JSON.stringify([{ a: 1 }]));
	fs.symlinkSync(path.join(outside, "leak.json"), path.join(root, "sym.json"));
	fs.writeFileSync(path.join(root, "proto.json"), '[{"__proto__":{"x":1},"gene":"A"}]');

	const engine = makeEngine(root, "ds-sec");
	expect(dispatchDatasetMcpTool(engine, "open_run", { dataFile: "../leak.json" }).ok).toBe(false);
	expect(dispatchDatasetMcpTool(engine, "open_run", { dataFile: "sym.json" }).ok).toBe(false);
	expect(dispatchDatasetMcpTool(engine, "open_run", { dataFile: "proto.json" }).ok).toBe(false);
	expect(dispatchDatasetMcpTool(engine, "open_run", { dataFile: "leak.json", artifactDir: outside }).ok).toBe(
		false,
	);

	// Valid in-project artifactDir works even without optional scratch/ subdirectory
	const inArt = path.join(root, "art");
	fs.mkdirSync(inArt, { recursive: true });
	fs.writeFileSync(path.join(inArt, "sub.json"), JSON.stringify([{ gene: "BRCA1" }]));
	expect(dispatchDatasetMcpTool(engine, "open_run", { dataFile: "sub.json", artifactDir: inArt }).ok).toBe(
		true,
	);
	expect(engine.getState().rows).toHaveLength(1);

	// Live pipeline ignores symlinked data/ directory and symlinked curation_outputs/*.json
	const pipeRoot = makeWorkspace();
	fs.mkdirSync(path.join(outside, "downloads", "PMC9"), { recursive: true });
	fs.writeFileSync(path.join(outside, "downloads", "PMC9", "p.pdf"), "%PDF-1.4\n");
	fs.symlinkSync(outside, path.join(pipeRoot, "data"));
	fs.mkdirSync(path.join(pipeRoot, "curation_outputs"), { recursive: true });
	fs.symlinkSync(path.join(outside, "leak.json"), path.join(pipeRoot, "curation_outputs", "PMC9.json"));
	const live = buildDatasetLivePipeline({
		scope: { projectCwd: pipeRoot },
		revision: 1,
		agStatus: "running",
		startedAt: "2026-12-29T11:55:00Z",
		lastAgentUpdateAt: "2026-12-29T11:59:00Z",
		paperIds: [],
		rowCount: 0,
		cells: [0, 0],
		dataMtime: null,
		nowMs: Date.parse("2026-12-29T12:00:00Z"),
	});
	expect(live.counts.retrievedPapers).toBe(0);
	expect(live.counts.extractedPapers).toBe(0);
});
