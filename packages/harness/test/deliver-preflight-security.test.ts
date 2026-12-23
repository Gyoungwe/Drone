import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDeliveryPreflight } from "../src/deliver-files/index.ts";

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

describe("runDeliveryPreflight linear-time regressions", () => {
	it("handles newline-heavy captions and unclosed markdown image prefixes in linear time", async () => {
		const cwd = await makeWorkspace("preflight-redos-");
		const blankLines = join(cwd, "blank_lines.md");
		await writeFile(blankLines, `# Results\n${" \n".repeat(8000)}See Figure 2.\n`);
		const unclosedImgs = join(cwd, "unclosed_imgs.md");
		await writeFile(unclosedImgs, `# Results\n${"![a".repeat(8000)}\nSee Figure 3.\n`);

		const t0 = performance.now();
		const blankAudit = await runDeliveryPreflight([blankLines], cwd);
		const imgAudit = await runDeliveryPreflight([unclosedImgs], cwd);
		expect(performance.now() - t0).toBeLessThan(500);

		expect(blankAudit?.profile).toBe("empirical_manuscript");
		expect(blankAudit?.danglingReferences).toEqual([
			{ file: "blank_lines.md", reference: "Figure 2", kind: "figure" },
		]);
		expect(imgAudit?.profile).toBe("empirical_manuscript");
		expect(imgAudit?.danglingReferences).toEqual([
			{ file: "unclosed_imgs.md", reference: "Figure 3", kind: "figure" },
		]);
	});
});

describe("runDeliveryPreflight >16 KiB and strict-mode regressions", () => {
	it("scans >16 KiB manuscripts in full so spoofed proposal headers cannot downgrade empirical drafts", async () => {
		const cwd = await makeWorkspace("preflight-16k-spoof-");
		const head = `# 研究计划书与实证研究报告 (Study Plan)\n\n${"Background literature context paragraph without stats.\n".repeat(320)}`;
		const body =
			"\n## Results\nTP53 increased significantly (p < 0.0001, FDR < 0.001, n = 48), see Figure 1 and Table 3.\n";
		const spoofed = join(cwd, "final_study.md");
		await writeFile(spoofed, head + body);

		const audit = await runDeliveryPreflight([spoofed], cwd, {
			docProfiles: { [spoofed]: "prospective_proposal" },
		});
		expect(audit?.profile).toBe("empirical_manuscript");
		expect(audit?.skippedChecks).toBeUndefined();
		expect(audit?.danglingReferences).toEqual([
			{ file: "final_study.md", reference: "Figure 1", kind: "figure" },
			{ file: "final_study.md", reference: "Table 3", kind: "table" },
		]);
		expect(audit?.warnings.length).toBeGreaterThanOrEqual(3);
	});

	it("classifies plain >16 KiB empirical paper.md as empirical_manuscript rather than general_doc", async () => {
		const cwd = await makeWorkspace("preflight-16k-paper-");
		const plainHead = `# Single-Cell Atlas of Lung Cancer\n\n## Introduction\n${"Detailed background and methods prose.\n".repeat(380)}`;
		const body = "\n## Results\nCluster 2 expanded significantly (p < 0.001, n = 36), see Figure 2.\n";
		const paper = join(cwd, "paper.md");
		await writeFile(paper, plainHead + body);

		const audit = await runDeliveryPreflight([paper], cwd);
		expect(audit?.profile).toBe("empirical_manuscript");
		expect(audit?.skippedChecks).toBeUndefined();
		expect(audit?.danglingReferences).toEqual([{ file: "paper.md", reference: "Figure 2", kind: "figure" }]);
	});

	it("does not exempt placeholder or pending figure lines inside empirical manuscripts", async () => {
		const cwd = await makeWorkspace("preflight-placeholder-");
		const doc = join(cwd, "manuscript.md");
		await writeFile(
			doc,
			[
				"# Results",
				"Cohort size n = 24 (p < 0.01).",
				"See Figure 3 (placeholder, to be generated).",
				"结果见 Figure 4（待补充）。",
				"附图 Table 2 待绘制。",
			].join("\n"),
		);

		const audit = await runDeliveryPreflight([doc], cwd);
		expect(audit?.profile).toBe("empirical_manuscript");
		expect(audit?.danglingReferences).toEqual([
			{ file: "manuscript.md", reference: "Figure 3", kind: "figure" },
			{ file: "manuscript.md", reference: "Figure 4", kind: "figure" },
			{ file: "manuscript.md", reference: "Table 2", kind: "table" },
		]);
	});

	it("refuses explicit prospective_proposal downgrade on figures-only deliveries", async () => {
		const cwd = await makeWorkspace("preflight-fig-only-");
		const fig = join(cwd, "fig1.png");
		await writeFile(fig, "png-bytes");

		const audit = await runDeliveryPreflight([fig], cwd, {
			docProfiles: { [fig]: "prospective_proposal" },
		});
		expect(audit?.profile).toBe("empirical_report");
		expect(audit?.skippedChecks).toBeUndefined();
		expect(audit?.warnings.length).toBeGreaterThanOrEqual(3);
	});
});
