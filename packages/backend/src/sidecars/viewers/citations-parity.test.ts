import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, expect, it } from "vitest";
import { CitationsViewerEngine } from "./citations";
import { readBoundedFileSync } from "./citations-file-loader";
import { dispatchCitationsMcpTool } from "./viewer-mcp";

const tmpDirs: string[] = [];
function makeWorkspace(): string {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "drone-citations-parity-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tmpDirs.length) {
		const d = tmpDirs.pop();
		if (d) fs.rmSync(d, { recursive: true, force: true });
	}
});

function writeFixtureFiles(root: string, opts?: { ref1Status?: string; claimVerdict?: string }) {
	fs.writeFileSync(
		path.join(root, "extraction.json"),
		JSON.stringify({
			references: [
				{
					id: "ref1",
					title: "Alpha Sleep Study",
					authors: [["Jane", "Doe"], "J. Smith"],
					year: 2024,
					doi: "10.1000/alpha",
				},
				{ id: "ref2", title: "Beta Cohort", authors: "Lee K", year: 2023 },
				{ id: "ref3", title: "Gamma Missing", year: 2022 },
				{ id: "ref4", title: "Delta Skipped", year: 2021 },
			],
			citations: [
				{
					reference_ids: ["ref1"],
					snippets: ["Green space reduced insomnia by 18% (Doe et al., 2024)."],
					attributed_points: [{ text: "Green space reduces insomnia by 18%", snippet_index: 0 }],
				},
				{
					reference_ids: ["ref2"],
					snippets: ["Cohort size was 5,000 (Lee, 2023)."],
					attributed_points: [{ text: "Cohort had 5000 participants", snippet_index: 0 }],
				},
				{
					reference_ids: ["ref3"],
					snippets: ["Unverified claim (Gamma, 2022)."],
					attributed_points: [{ text: "No PDF available claim", snippet_index: 0 }],
				},
			],
		}),
	);
	fs.writeFileSync(
		path.join(root, "verification.json"),
		JSON.stringify([
			{
				ref_id: "ref1",
				status: opts?.ref1Status ?? "CORRECT",
				matched_source: "CrossRef",
				matched_fields: { title: "Alpha Sleep Study" },
				discrepancies: [],
			},
			{ ref_id: "ref2", status: "MINOR_INCONSISTENCY", discrepancies: ["Year differs by 1"] },
			{
				ref_id: "ref3",
				status: "MAJOR_INCONSISTENCY",
				matched_source: null,
				matched_fields: null,
				discrepancies: ["Title not found"],
			},
		]),
	);
	fs.writeFileSync(
		path.join(root, "fact_check.json"),
		JSON.stringify([
			{
				ref_id: "ref1",
				claim: "Green space reduces insomnia by 18%",
				verdict: opts?.claimVerdict ?? "SUPPORTED",
				evidence: ["Insomnia dropped 18%.", "p < 0.01"],
				rationale: "Direct match",
			},
			{
				ref_id: "ref2",
				claim: "Cohort had 5000 participants",
				verdict: "INCONCLUSIVE",
				evidence: "Sample size not explicitly reported.",
			},
			{ ref_id: "ref3", claim: "No PDF available claim", verdict: "NO_FULLTEXT", evidence: "" },
		]),
	);
	fs.writeFileSync(
		path.join(root, "manuscript.md"),
		"--- PAGE 1 ---\nIntro text.\n--- PAGE 2 ---\nResults text.",
	);
	fs.writeFileSync(path.join(root, "ref1.pdf"), "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n");
	fs.writeFileSync(path.join(root, "refs-beta.pdf"), "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
}

function makeEngine(root: string, id: string): CitationsViewerEngine {
	return new CitationsViewerEngine({
		instanceId: id,
		pluginKey: "builtin:literature",
		viewId: "citations",
		projectCwd: root,
	});
}

it("loads extraction/verification/factCheck/manuscript/referencesPaths and exposes full AG get_state", () => {
	const root = makeWorkspace();
	writeFixtureFiles(root);
	const engine = makeEngine(root, "cit-1");

	const res = dispatchCitationsMcpTool(engine, "load_audit", {
		extractionPath: "extraction.json",
		verificationPath: "verification.json",
		factCheckPath: "fact_check.json",
		manuscriptPath: "manuscript.md",
		referencesPaths: { ref2: "refs-beta.pdf" },
		tab: "CLAIMS",
	});
	expect(res.ok).toBe(true);

	const st = engine.getState();
	expect(st).toMatchObject({
		empty: false,
		revision: 1,
		activeTab: "CLAIMS",
		extractionPath: "extraction.json",
		verificationPath: "verification.json",
		factCheckPath: "fact_check.json",
		manuscriptPath: "manuscript.md",
		manuscriptName: "manuscript.md",
	});
	expect(st.pages).toEqual([
		{ page: 1, text: "Intro text." },
		{ page: 2, text: "Results text." },
	]);
	expect(
		st.references.map((r) => [r.key, r.verificationStatus, r.verificationLabel, r.status, r.pdfAvailable]),
	).toEqual([
		["ref1", "CORRECT", "Correct", "verified", true],
		["ref2", "MINOR_INCONSISTENCY", "Minor inconsistency", "mismatch", true],
		["ref3", "MAJOR_INCONSISTENCY", "Major inconsistency", "missing", false],
		["ref4", "SKIPPED", "Skipped", "unverified", false],
	]);
	expect(st.references[0]?.authors).toBe("Jane Doe, J. Smith");
	expect(st.references[0]?.matchedSource).toBe("CrossRef");
	expect(st.claims.map((c) => [c.citationKey, c.verdict, c.claimLabel])).toEqual([
		["ref1", "supported", "Supported"],
		["ref2", "partial", "Inconclusive"],
		["ref3", "unverified", "No full text"],
	]);
	expect(st.claims[0]?.evidenceQuote).toBe("Insomnia dropped 18%. ... p < 0.01");

	// Omitting tab preserves activeTab across reload
	expect(
		dispatchCitationsMcpTool(engine, "load_audit", {
			extractionPath: "extraction.json",
			manuscriptPath: "manuscript.md",
		}).ok,
	).toBe(true);
	expect(engine.getState().activeTab).toBe("CLAIMS");
});

it("binds reviewed marks to finding digests across reloads and clears on manuscript/extraction switch", () => {
	const root = makeWorkspace();
	writeFixtureFiles(root);
	const engine = makeEngine(root, "cit-2");
	const baseArgs = {
		extractionPath: "extraction.json",
		verificationPath: "verification.json",
		factCheckPath: "fact_check.json",
		manuscriptPath: "manuscript.md",
	};
	engine.loadAudit(baseArgs);

	const claimKey = engine.getState().claims[0]?.attributedKey ?? "";
	engine.setReviewed({ kind: "reference", key: "ref1", reviewed: true });
	engine.setReviewed({ kind: "reference", key: "ref2", reviewed: true });
	engine.setReviewed({ kind: "claim", key: claimKey, reviewed: true });

	// Identical reload preserves marks
	engine.loadAudit(baseArgs);
	expect(Object.keys(engine.getState().reviewed.references)).toEqual(["ref1", "ref2"]);
	expect(Object.keys(engine.getState().reviewed.attributedClaims)).toEqual([claimKey]);

	// Changed findings prune stale marks while keeping unchanged ref2
	writeFixtureFiles(root, { ref1Status: "MINOR_INCONSISTENCY", claimVerdict: "INCONCLUSIVE" });
	engine.loadAudit(baseArgs);
	expect(Object.keys(engine.getState().reviewed.references)).toEqual(["ref2"]);
	expect(Object.keys(engine.getState().reviewed.attributedClaims)).toEqual([]);

	// Switching manuscriptPath clears all marks
	fs.writeFileSync(path.join(root, "manuscript-v2.txt"), "Page one\fPage two");
	engine.loadAudit({
		extractionPath: "extraction.json",
		verificationPath: "verification.json",
		manuscriptPath: "manuscript-v2.txt",
	});
	expect(engine.getState().reviewed).toEqual({ references: {}, attributedClaims: {} });
	expect(engine.getState().pages).toEqual([
		{ page: 1, text: "Page one" },
		{ page: 2, text: "Page two" },
	]);
});

it("supports safe PDF reference attachment and legacy citations_* MCP aliases", () => {
	const root = makeWorkspace();
	writeFixtureFiles(root);
	fs.writeFileSync(path.join(root, "uploaded-ref3.pdf"), "%PDF-1.5\nbody\n");
	fs.writeFileSync(path.join(root, "fake.pdf"), "NOT-A-PDF");
	fs.writeFileSync(path.join(root, "paper.pdf"), "%PDF-1.6\nbody\n");

	const engine = makeEngine(root, "cit-3");
	expect(
		dispatchCitationsMcpTool(engine, "citations_load_audit", {
			extractionPath: "extraction.json",
			manuscriptPath: "paper.pdf",
		}).ok,
	).toBe(true);
	expect(dispatchCitationsMcpTool(engine, "citations_get_state").ok).toBe(true);

	const attached = engine.attachReferencePdf({ refId: "ref3", filePath: "uploaded-ref3.pdf" });
	expect(attached.trigger).toBe("Citation Audit Trigger");
	expect(attached.state.references.find((r) => r.key === "ref3")?.pdfAvailable).toBe(true);
	expect(attached.state.referenceAttachments.find((a) => a.refId === "ref3")?.source).toBe("uploaded");

	expect(() => engine.attachReferencePdf({ refId: "ref3", filePath: "fake.pdf" })).toThrow(
		/PDF invalid header/u,
	);
	expect(() => engine.attachReferencePdf({ refId: "__proto__", filePath: "uploaded-ref3.pdf" })).toThrow(
		/Invalid reference ID/u,
	);
});

it("enforces path traversal, symlink escape, control-char, prototype-pollution, and size limits", () => {
	const root = makeWorkspace();
	const outside = makeWorkspace();
	fs.writeFileSync(path.join(outside, "secret.json"), JSON.stringify({ references: [], citations: [] }));
	fs.symlinkSync(path.join(outside, "secret.json"), path.join(root, "link.json"));
	fs.symlinkSync(outside, path.join(root, "linkdir"));
	fs.writeFileSync(path.join(root, "polluted.json"), '{"__proto__":{"polluted":true},"references":[]}');
	fs.writeFileSync(path.join(root, "ok.json"), JSON.stringify({ references: [], citations: [] }));
	fs.writeFileSync(path.join(root, "big.txt"), "x".repeat(128));

	const engine = makeEngine(root, "cit-sec");
	for (const bad of [
		"../secret.json",
		"/etc/passwd",
		"~/secret.json",
		"C:/secret.json",
		"ok.json\u0000",
		"ok\n.json",
	]) {
		expect(dispatchCitationsMcpTool(engine, "load_audit", { extractionPath: bad }).ok).toBe(false);
	}
	expect(dispatchCitationsMcpTool(engine, "load_audit", { extractionPath: "link.json" }).ok).toBe(false);
	expect(dispatchCitationsMcpTool(engine, "load_audit", { extractionPath: "linkdir/secret.json" }).ok).toBe(
		false,
	);
	expect(dispatchCitationsMcpTool(engine, "load_audit", { extractionPath: "polluted.json" }).ok).toBe(false);
	expect(
		dispatchCitationsMcpTool(engine, "load_audit", {
			extractionPath: "ok.json",
			referencesPaths: JSON.parse('{"constructor":"ok.json"}') as Record<string, string>,
		}).ok,
	).toBe(false);
	expect(() => readBoundedFileSync(path.join(root, "big.txt"), 64)).toThrow(/exceeds/u);

	// Reject arbitrary artifactDir outside projectCwd (absolute, traversal, or symlink)
	expect(
		dispatchCitationsMcpTool(engine, "load_audit", {
			extractionPath: "secret.json",
			artifactDir: outside,
		}).ok,
	).toBe(false);
	expect(
		dispatchCitationsMcpTool(engine, "load_audit", {
			extractionPath: "secret.json",
			artifactDir: "linkdir",
		}).ok,
	).toBe(false);
	expect(
		dispatchCitationsMcpTool(engine, "load_audit", {
			extractionPath: "secret.json",
			artifactDir: "../",
		}).ok,
	).toBe(false);

	// Permit valid in-project artifactDir and sanitize prototype-key reference IDs
	const artDir = path.join(root, "artifacts");
	fs.mkdirSync(artDir, { recursive: true });
	fs.writeFileSync(
		path.join(artDir, "in-proj.json"),
		JSON.stringify({ references: [{ id: "toString", title: "Safe Title" }], citations: [] }),
	);
	expect(
		dispatchCitationsMcpTool(engine, "load_audit", {
			extractionPath: "in-proj.json",
			artifactDir: artDir,
		}).ok,
	).toBe(true);
	expect(engine.getState().references[0]?.key).toBe("ref-1");
	expect(() => engine.setReviewed({ kind: "reference", key: "__proto__", reviewed: true })).toThrow(
		/Invalid review key/u,
	);
});
