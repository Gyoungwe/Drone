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
