import { describe, expect, it } from "vitest";
import { auditHtmlAssetPolicy, generateCspNonce } from "./asset-policy";
import {
	CitationsViewerEngine,
	CuratedDatasetViewerEngine,
	dispatchCitationsMcpTool,
	dispatchDatasetMcpTool,
	EMPTY_DATASET_PROMPT_ZH,
	EMPTY_SESSION_PROMPT_ZH,
	renderBootstrapHtml,
	renderViewerHtml,
	sanitizeCsvCell,
} from "./viewers";

describe("CitationsViewerEngine & citations_viewer MCP protocol", () => {
	it("shows empty project prompt initially, loads audit, filters, builds review payload, and blocks cross-project access", () => {
		const engine = new CitationsViewerEngine({
			instanceId: "inst_citations_01",
			pluginKey: "builtin:literature",
			viewId: "citations",
			projectCwd: "/proj/alpha",
			sessionId: "sess-1",
		});

		const emptyState = dispatchCitationsMcpTool(engine, "get_state");
		expect(emptyState.ok).toBe(true);
		expect((emptyState.structuredContent as { empty: boolean; emptyPrompt: string }).empty).toBe(true);
		expect((emptyState.structuredContent as { emptyPrompt: string }).emptyPrompt).toBe(
			EMPTY_SESSION_PROMPT_ZH,
		);

		// Cross-project read is blocked
		const crossRead = dispatchCitationsMcpTool(engine, "get_state", {}, { projectCwd: "/proj/beta" });
		expect(crossRead.ok).toBe(false);

		const loaded = dispatchCitationsMcpTool(
			engine,
			"load_audit",
			{
				title: "Discussion Citations Audit",
				manuscriptName: "draft-v2.pdf",
				claims: [
					{
						id: "c1",
						claimText: "Green space reduces insomnia risk by 18%",
						verdict: "partial",
						citationKey: "Smith2024",
						locator: "p.14",
						page: 14,
						evidenceQuote: "Observed reduction was 12% in urban cohorts.",
					},
					{
						id: "c2",
						claimText: "Baseline cohort included 5,000 participants",
						verdict: "supported",
						citationKey: "Lee2023",
						locator: "p.4",
						page: 4,
					},
				],
				references: [
					{ key: "Smith2024", title: "Urban Green Space & Sleep", year: "2024", status: "verified" },
				],
			},
			{ projectCwd: "/proj/alpha", sessionId: "sess-1" },
		);
		expect(loaded.ok).toBe(true);
		const st = engine.getState();
		expect(st.empty).toBe(false);
		expect(st.summary).toEqual({ total: 2, supported: 1, partial: 1, contradicted: 0, unverified: 0 });

		const filtered = engine.setFilter({ verdict: "partial" });
		expect(filtered.claims.map((c) => c.id)).toEqual(["c1"]);

		const review = engine.buildReviewPayload("c1");
		expect(review?.locator).toBe("p.14");
		expect(review?.reviewSnippet).toContain("partial");
		expect(review?.requiresUserReview).toBe(true);
	});
});

describe("CuratedDatasetViewerEngine & curated_dataset_viewer MCP protocol", () => {
	it("supports open_run, get_progress, optimistic revision update_run, set_view, CSV formula escaping, and clear_run", () => {
		const engine = new CuratedDatasetViewerEngine({
			instanceId: "inst_dataset_01",
			pluginKey: "builtin:compute",
			viewId: "dataset",
			projectCwd: "/proj/alpha",
		});

		expect(engine.getState().emptyPrompt).toBe(EMPTY_DATASET_PROMPT_ZH);

		const opened = dispatchDatasetMcpTool(engine, "open_run", {
			runId: "run-42",
			title: "Clinical Outcomes Table",
			columns: ["gene", "formula_note", "unit"],
			total: 2,
			completed: 1,
			status: "running",
			rows: [
				{
					id: "r1",
					values: { gene: "BRCA1", formula_note: "=CMD|' /C calc'!A0", unit: "mg/L" },
					locator: "Table 1",
				},
			],
		});
		expect(opened.ok).toBe(true);
		expect(engine.getProgress()).toMatchObject({ runId: "run-42", completed: 1, total: 2, revision: 1 });

		// Valid revision update succeeds
		const updated = dispatchDatasetMcpTool(engine, "update_run", {
			expectedRevision: 1,
			completed: 2,
			status: "completed",
			upsertRows: [
				{
					id: "r2",
					values: { gene: "TP53", formula_note: "+SUM(A1:A2)", unit: "@bad" },
				},
			],
		});
		expect(updated.ok).toBe(true);
		expect(engine.getProgress().revision).toBe(2);

		// Stale revision update fails with REVISION_CONFLICT
		const conflict = dispatchDatasetMcpTool(engine, "update_run", {
			expectedRevision: 1,
			completed: 2,
		});
		expect(conflict.ok).toBe(false);
		expect(conflict.errorCode).toBe("REVISION_CONFLICT");

		// CSV export neutralizes formula injection
		const csv = engine.exportCsv();
		expect(csv).toContain("'=CMD|' /C calc'!A0");
		expect(csv).toContain("'+SUM(A1:A2)");
		expect(csv).toContain("'@bad");
		expect(sanitizeCsvCell("  -2+3")).toBe("'  -2+3");
		expect(sanitizeCsvCell("\t=HYPERLINK()")).toBe(`"'\t=HYPERLINK()"`);

		// set_view filters without mutating totalRowCount
		const viewed = dispatchDatasetMcpTool(engine, "set_view", { search: "TP53" });
		expect(viewed.ok).toBe(true);
		expect((viewed.structuredContent as { rows: unknown[]; totalRowCount: number }).rows).toHaveLength(1);
		expect((viewed.structuredContent as { totalRowCount: number }).totalRowCount).toBe(2);

		const cleared = dispatchDatasetMcpTool(engine, "clear_run");
		expect(cleared.ok).toBe(true);
		expect(engine.getState().empty).toBe(true);
	});

	it("renders offline HTML with fresh nonces and zero prohibited external dependencies", () => {
		const nonce = generateCspNonce();
		const bootHtml = renderBootstrapHtml("inst_html_01", nonce);
		const citHtml = renderViewerHtml({ viewId: "citations", instanceId: "inst_html_01", nonce });
		const dsHtml = renderViewerHtml({ viewId: "dataset", instanceId: "inst_html_01", nonce });
		for (const html of [bootHtml, citHtml, dsHtml]) {
			expect(html).toContain(`nonce="${nonce}"`);
			expect(html).not.toContain("fonts.gstatic.com");
			expect(html).not.toContain("pdfjs-dist@3.4.120");
			expect(auditHtmlAssetPolicy(html)).toEqual([]);
		}
	});
});

it("blocks cross-project dataset mutations and neutralizes CR/quote CSV formula prefixes", () => {
	const engine = new CuratedDatasetViewerEngine({
		instanceId: "inst_dataset_02",
		pluginKey: "builtin:compute",
		viewId: "dataset",
		projectCwd: "/proj/alpha",
	});
	dispatchDatasetMcpTool(engine, "open_run", {
		runId: "r-sec",
		columns: ["col"],
		rows: [{ id: "1", values: { col: "ok" } }],
	});
	expect(dispatchDatasetMcpTool(engine, "get_progress", {}, { projectCwd: "/proj/beta" }).ok).toBe(false);
	expect(dispatchDatasetMcpTool(engine, "set_view", { search: "ok" }, { projectCwd: "/proj/beta" }).ok).toBe(
		false,
	);
	expect(dispatchDatasetMcpTool(engine, "clear_run", {}, { projectCwd: "/proj/beta" }).ok).toBe(false);
	expect(engine.getState().totalRowCount).toBe(1);
	expect(sanitizeCsvCell("\rfoo")).toBe(`"'\nfoo"`);
	expect(sanitizeCsvCell('"=CMD()')).toBe(`"'""=CMD()"`);
});
