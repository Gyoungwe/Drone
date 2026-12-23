import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
	type DeliverFilesDetails,
	makeDeliverFilesTool,
	PI_BOTS_HANDOFF_QUERY_CHANNEL,
	PI_BOTS_HANDOFF_VERIFY_CHANNEL,
	runDeliveryPreflight,
} from "../src/deliver-files/index.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function makeWorkspace(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

describe("runDeliveryPreflight", () => {
	it("returns undefined for non-manuscript, non-figure deliverables", async () => {
		const cwd = await makeWorkspace("preflight-plain-");
		const pdf = join(cwd, "report.pdf");
		const csv = join(cwd, "counts.csv");
		await writeFile(pdf, "pdf-bytes");
		await writeFile(csv, "gene,count\nA,10\n");

		const audit = await runDeliveryPreflight([pdf, csv], cwd);
		expect(audit).toBeUndefined();
	});

	it("flags raster figures without vector pairs and missing Source Data / reproducibility manifests", async () => {
		const cwd = await makeWorkspace("preflight-raster-");
		const figsDir = join(cwd, "figures");
		await mkdir(figsDir, { recursive: true });
		const fig1Png = join(figsDir, "fig1.png");
		const fig2Png = join(figsDir, "fig2.png");
		const fig2Pdf = join(figsDir, "fig2.pdf");
		await writeFile(fig1Png, "png-1");
		await writeFile(fig2Png, "png-2");
		await writeFile(fig2Pdf, "pdf-2");

		const audit = await runDeliveryPreflight([fig1Png, fig2Png], cwd);
		expect(audit).toBeDefined();
		expect(audit?.scope).toBe("figures");
		expect(audit?.rasterFiguresWithoutVector).toEqual(["figures/fig1.png"]);
		expect(audit?.hasSourceData).toBe(false);
		expect(audit?.hasReproducibilityManifest).toBe(false);
		expect(audit?.warnings).toHaveLength(3);
	});

	it("detects dangling Figure/Table cross-references while accepting captioned or file-backed refs", async () => {
		const cwd = await makeWorkspace("preflight-xref-");
		const figsDir = join(cwd, "figures");
		const reproDir = join(cwd, "reproducibility");
		await mkdir(figsDir, { recursive: true });
		await mkdir(reproDir, { recursive: true });
		const fig1Pdf = join(figsDir, "fig1.pdf");
		const fig1Png = join(figsDir, "fig1.png");
		const sourceData = join(cwd, "Source Data.xlsx");
		const manuscript = join(cwd, "manuscript.md");
		await writeFile(fig1Pdf, "pdf-1");
		await writeFile(fig1Png, "png-1");
		await writeFile(sourceData, "xlsx-bytes");
		await writeFile(
			manuscript,
			[
				"# Results",
				"As shown in Fig. 1a and Figure 2, expression increased (Table 1; Table 2; Supplementary Figure S1).",
				"",
				"## Table 1: Cohort summary",
				"| Group | n |",
				"|---|---|",
				"| Case | 20 |",
			].join("\n"),
		);

		const audit = await runDeliveryPreflight([manuscript, fig1Png, fig1Pdf, sourceData], cwd);
		expect(audit).toBeDefined();
		expect(audit?.scope).toBe("manuscript-and-figures");
		expect(audit?.rasterFiguresWithoutVector).toEqual([]);
		expect(audit?.hasSourceData).toBe(true);
		expect(audit?.hasReproducibilityManifest).toBe(true);
		expect(audit?.danglingReferences).toEqual([
			{ file: "manuscript.md", reference: "Figure 2", kind: "figure" },
			{ file: "manuscript.md", reference: "Figure S1", kind: "figure" },
			{ file: "manuscript.md", reference: "Table 2", kind: "table" },
		]);
		expect(audit?.warnings).toHaveLength(1);
		expect(audit?.warnings[0]).toContain("manuscript.md:Figure 2");
	});
});

describe("runDeliveryPreflight confinement", () => {
	it("refuses out-of-workspace reads and symlink escapes in preflight scans", async () => {
		const cwd = await makeWorkspace("preflight-confined-");
		const outside = await makeWorkspace("preflight-outside-");
		const secretMd = join(outside, "secret.md");
		await writeFile(secretMd, "Confidential reference to Figure 99 and Table 88.\n");
		await writeFile(join(outside, "Source Data.xlsx"), "outside-source-data");
		await writeFile(join(outside, "fig1.pdf"), "outside-vector");

		const escapedMdLink = join(cwd, "paper.md");
		const escapedFigsLink = join(cwd, "figures");
		const localFig = join(cwd, "fig1.png");
		await writeFile(localFig, "png-only");
		await symlink(secretMd, escapedMdLink);
		await symlink(outside, escapedFigsLink);

		const audit = await runDeliveryPreflight([escapedMdLink, secretMd, localFig], cwd);
		expect(audit).toBeDefined();
		expect(audit?.danglingReferences).toEqual([]);
		expect(audit?.hasSourceData).toBe(false);
		expect(audit?.rasterFiguresWithoutVector).toEqual(["fig1.png"]);
	});
});

describe("deliver_files preflight + review-gate synergy", () => {
	it("still refuses unreviewed analysis-results figures/manuscripts via review-gate", async () => {
		const cwd = await makeWorkspace("preflight-gate-block-");
		const runDir = join(cwd, "analysis-results", "run-9");
		await mkdir(runDir, { recursive: true });
		const fig = join(runDir, "fig1.png");
		await writeFile(fig, "png");
		const bus = createEventBus();
		bus.on(PI_BOTS_HANDOFF_QUERY_CHANNEL, (raw) => {
			(raw as { reply?: (v: unknown) => void }).reply?.({ found: false });
		});

		const tool = makeDeliverFilesTool(bus);
		await expect(
			tool.execute("tc-block", { files: [{ path: fig }] }, undefined, undefined, { cwd } as never),
		).rejects.toThrow("no completed review handoff found");
	});

	it("attaches deliveryAudit after signed review-gate pass on analysis-results deliverables", async () => {
		const cwd = await makeWorkspace("preflight-gate-pass-");
		const runDir = join(cwd, "analysis-results", "run-10");
		await mkdir(runDir, { recursive: true });
		const manuscript = join(runDir, "manuscript.md");
		const fig = join(runDir, "fig1.png");
		const manuscriptText = "# Draft\nSee Figure 1 and Figure 3.\n";
		const figBytes = "png-raw";
		await writeFile(manuscript, manuscriptText);
		await writeFile(fig, figBytes);
		const sha = (content: string) => createHash("sha256").update(content).digest("hex");

		const bus = createEventBus();
		bus.on(PI_BOTS_HANDOFF_QUERY_CHANNEL, (raw) => {
			(raw as { reply?: (v: unknown) => void }).reply?.({
				found: true,
				signed: true,
				signatureValid: true,
				filesUnchanged: true,
				handoff: {
					id: "ho-10",
					runId: "run-10",
					botId: "review",
					bundledReview: true,
					verdict: "pass",
					signature: "sig-ok",
					reviewedFiles: [
						{ path: manuscript, sha256: sha(manuscriptText) },
						{ path: fig, sha256: sha(figBytes) },
					],
				},
			});
		});
		bus.on(PI_BOTS_HANDOFF_VERIFY_CHANNEL, (raw) => {
			(raw as { reply?: (v: unknown) => void }).reply?.({ valid: true });
		});

		const tool = makeDeliverFilesTool(bus);
		const result = await tool.execute(
			"tc-pass",
			{ files: [{ path: manuscript }, { path: fig }] },
			undefined,
			undefined,
			{ cwd } as never,
		);
		const details = result.details as DeliverFilesDetails;
		expect(details.files[0]?.review).toEqual({ independent: true });
		expect(details.files[1]?.review).toEqual({ independent: true });
		expect(details.deliveryAudit?.rasterFiguresWithoutVector).toEqual(["analysis-results/run-10/fig1.png"]);
		expect(details.deliveryAudit?.profile).toBe("empirical_manuscript");
		expect(details.deliveryAudit?.skippedChecks).toBeUndefined();
		expect(details.deliveryAudit?.danglingReferences).toEqual([
			{ file: "analysis-results/run-10/manuscript.md", reference: "Figure 3", kind: "figure" },
		]);
		const firstBlock = result.content[0];
		expect(firstBlock?.type).toBe("text");
		if (firstBlock?.type === "text") {
			expect(firstBlock.text).toContain("Delivery preflight warnings");
		}
	});
});

describe("runDeliveryPreflight non-empirical profiles", () => {
	it("produces zero false positives for inferred prospective grant proposals with Figure 1–6", async () => {
		const cwd = await makeWorkspace("preflight-proposal-");
		const proposal = join(cwd, "基金申请书_研究计划.md");
		await writeFile(
			proposal,
			[
				"# 国家自然科学基金申请书（不含结果）",
				"## 拟开展工作计划与预期结果",
				"本课题拟绘制 Figure 1–6 展示整体技术路线与预期研究框架，并在 Table 1–2 规划样本量。",
				"所有 Figure 2 和 Figure 5 均为前瞻规划图，当前阶段无实验结果。",
			].join("\n"),
		);
		const audit = await runDeliveryPreflight([proposal], cwd);
		expect(audit?.profile).toBe("prospective_proposal");
		expect(audit?.skippedChecks).toEqual(["sourceData", "reproducibilityManifest", "danglingReferences"]);
		expect(audit?.warnings).toEqual([]);
	});

	it("still checks vector pair when a prospective_proposal actually delivers a raster figure", async () => {
		const cwd = await makeWorkspace("preflight-proposal-fig-");
		const proposal = join(cwd, "grant_proposal.md");
		const fig = join(cwd, "roadmap.png");
		await writeFile(proposal, "# Grant Proposal\nPlanned Figure 1 and Figure 2.\n");
		await writeFile(fig, "png-bytes");
		const audit = await runDeliveryPreflight([proposal, fig], cwd, {
			docProfiles: { [proposal]: "prospective_proposal" },
		});
		expect(audit?.profile).toBe("prospective_proposal");
		expect(audit?.rasterFiguresWithoutVector).toEqual(["roadmap.png"]);
		expect(audit?.warnings).toEqual(["Raster figure(s) missing vector (.pdf/.svg) pair: roadmap.png"]);
	});

	it("defaults plain non-empirical markdown to general_doc without source/repro warnings", async () => {
		const cwd = await makeWorkspace("preflight-general-");
		const note = join(cwd, "meeting-notes.md");
		await writeFile(note, "# Weekly Sync\nReviewed agenda items and mentioned Fig. 2 from paper.\n");
		const audit = await runDeliveryPreflight([note], cwd);
		expect(audit?.profile).toBe("general_doc");
		expect(audit?.warnings).toEqual([]);
	});
});

describe("runDeliveryPreflight literature surveys", () => {
	it("skips source/repro/prose-ref warnings and only flags broken or escaped local images", async () => {
		const cwd = await makeWorkspace("preflight-survey-");
		const outside = await makeWorkspace("preflight-survey-out-");
		await writeFile(join(outside, "secret.png"), "outside");
		await writeFile(join(cwd, "ok.png"), "local-ok");
		await symlink(join(outside, "secret.png"), join(cwd, "escape.png"));
		const survey = join(cwd, "工具选型调研报告.md");
		await writeFile(
			survey,
			[
				"# 单细胞工具选型调研报告",
				"如 Smith et al. (Fig. 2) 与 Table 3 所述，该方法性能较优。",
				"![badge](https://example.com/badge.png)",
				"![valid](./ok.png)",
			].join("\n"),
		);
		const cleanAudit = await runDeliveryPreflight([survey], cwd);
		expect(cleanAudit?.profile).toBe("literature_survey");
		expect(cleanAudit?.skippedChecks).toEqual([
			"sourceData",
			"reproducibilityManifest",
			"proseCrossReferences",
		]);
		expect(cleanAudit?.warnings).toEqual([]);

		await writeFile(survey, "# 文献综述\n![broken](./missing.png)\n![escape](./escape.png)\n");
		const brokenAudit = await runDeliveryPreflight([survey], cwd);
		expect(brokenAudit?.danglingReferences).toEqual([
			{ file: "工具选型调研报告.md", reference: "./missing.png", kind: "figure" },
			{ file: "工具选型调研报告.md", reference: "./escape.png", kind: "figure" },
		]);
		expect(brokenAudit?.warnings).toHaveLength(1);
	});
});

describe("runDeliveryPreflight empirical strictness and overrides", () => {
	it("keeps strict empirical checks when Results/stats/data exist or prospective lines are mixed", async () => {
		const cwd = await makeWorkspace("preflight-empirical-strict-");
		const fig = join(cwd, "fig1.png");
		await writeFile(fig, "png");
		expect((await runDeliveryPreflight([fig], cwd))?.profile).toBe("empirical_report");

		const doc = join(cwd, "plan_with_results.md");
		await writeFile(
			doc,
			"# 研究计划与结果\n## Results\nExpression increased (p < 0.001, n = 42), see Figure 2.\n拟绘制 Figure 4 展示下一步验证方案。\n",
		);
		const audit = await runDeliveryPreflight([doc], cwd);
		expect(audit?.profile).toBe("empirical_manuscript");
		expect(audit?.skippedChecks).toBeUndefined();
		expect(audit?.danglingReferences).toEqual([
			{ file: "plan_with_results.md", reference: "Figure 2", kind: "figure" },
		]);
		expect(audit?.warnings).toHaveLength(3);

		const proposalWithData = join(cwd, "proposal_only.md");
		const csv = join(cwd, "counts.csv");
		await writeFile(proposalWithData, "# Proposal\nPlanned Figure 1.\n");
		await writeFile(csv, "gene,val\nA,1\n");
		expect((await runDeliveryPreflight([proposalWithData, csv], cwd))?.profile).toBe("empirical_manuscript");
	});

	it("honors YAML frontmatter and explicit deliver_files docProfile, ignoring escaped symlinks", async () => {
		const cwd = await makeWorkspace("preflight-fm-");
		const outside = await makeWorkspace("preflight-fm-out-");
		const outsideFile = join(outside, "escaped.md");
		await writeFile(outsideFile, "---\ndoc_type: proposal\n---\n# Proposal\nFigure 1.\n");
		const symlinkFile = join(cwd, "link.md");
		await symlink(outsideFile, symlinkFile);
		expect((await runDeliveryPreflight([symlinkFile], cwd))?.profile).toBe("general_doc");

		const fmProposal = join(cwd, "draft.md");
		await writeFile(fmProposal, "---\ndoc_type: proposal\n---\n# Draft\nSee Figure 1 and Table 1.\n");
		const fmProposalAudit = await runDeliveryPreflight([fmProposal], cwd);
		expect(fmProposalAudit?.profile).toBe("prospective_proposal");
		expect(fmProposalAudit?.warnings).toEqual([]);

		const fmManuscript = join(cwd, "summary.md");
		await writeFile(fmManuscript, "---\ndoc_type: manuscript\n---\n# Summary\nSee Figure 2.\n");
		expect((await runDeliveryPreflight([fmManuscript], cwd))?.profile).toBe("empirical_manuscript");

		const tool = makeDeliverFilesTool(createEventBus());
		const res = await tool.execute(
			"tc-explicit",
			{ files: [{ path: fmManuscript, docProfile: "prospective_proposal" }] },
			undefined,
			undefined,
			{ cwd } as never,
		);
		const details = res.details as DeliverFilesDetails;
		expect(details.deliveryAudit?.profile).toBe("prospective_proposal");
		expect(details.deliveryAudit?.warnings).toEqual([]);
	});
});

it("refuses frontmatter or docProfile downgrade on empirical manuscripts, data, scripts, or figures", async () => {
	const cwd = await makeWorkspace("preflight-no-downgrade-");
	const msDir = join(cwd, "manuscript");
	await mkdir(msDir, { recursive: true });
	const spoofed = join(msDir, "final.md");
	await writeFile(
		spoofed,
		"---\ndoc_type: proposal\n---\n# Results\nExpression rose (p < 0.001, n = 24), see Figure 2.\n",
	);
	const fmAudit = await runDeliveryPreflight([spoofed], cwd);
	expect(fmAudit?.profile).toBe("empirical_manuscript");
	expect(fmAudit?.skippedChecks).toBeUndefined();
	expect(fmAudit?.danglingReferences).toEqual([
		{ file: "manuscript/final.md", reference: "Figure 2", kind: "figure" },
	]);

	const csv = join(cwd, "counts.csv");
	await writeFile(csv, "gene,val\nTP53,42\n");
	const explicitDowngrade = await runDeliveryPreflight([spoofed, csv], cwd, {
		docProfiles: { [spoofed]: "general_doc" },
	});
	expect(explicitDowngrade?.profile).toBe("empirical_manuscript");
	expect(explicitDowngrade?.skippedChecks).toBeUndefined();

	const note = join(cwd, "report.md");
	const fig = join(cwd, "fig1.png");
	await writeFile(note, "---\ndoc_type: general\n---\n# Summary\nSee Figure 2.\n");
	await writeFile(fig, "png-bytes");
	const figDowngrade = await runDeliveryPreflight([note, fig], cwd);
	expect(figDowngrade?.profile).toBe("empirical_manuscript");
	expect(figDowngrade?.skippedChecks).toBeUndefined();
	expect(figDowngrade?.warnings.length).toBeGreaterThanOrEqual(3);
});
