import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyEntry } from "../src/router/classify.ts";
import { buildContextRecallEntry, extractMemoryProposalDraft } from "../src/router/recall-telemetry.ts";
import {
	directorySkillFile,
	directorySkillRoot,
	indexFile,
	persistIndex,
	projectIndexDir,
	readIndex,
} from "../src/router/store.ts";

const temps: string[] = [];
afterEach(async () => {
	while (temps.length) {
		const dir = temps.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("T886 project skill isolated persistence", () => {
	it("isolates project skills from global index.json while persisting project capability-directory", async () => {
		const indexDir = await mkdtemp(join(tmpdir(), "drone-t886-harness-"));
		temps.push(indexDir);
		const projectCwd = "/work/project-atac";
		const projectSkill = classifyEntry(
			{
				key: "skill:atac-peak-qc",
				kind: "skill",
				name: "atac-peak-qc",
				description: "ATAC-seq peak calling QC",
				scope: "project",
				origin: "project",
				path: "/work/project-atac/.pi/skills/atac-peak-qc/SKILL.md",
				tools: [],
				fingerprint: "fp-atac",
			},
			{},
			{ domain: "genomics", domainEngine: "laya-local" },
		);
		const { index } = await persistIndex(indexDir, [projectSkill], { cwd: projectCwd });
		expect(index.entries).toEqual([]);
		expect((await readIndex(indexDir))?.entries).toEqual([]);

		const projDir = projectIndexDir(indexDir, projectCwd);
		const projIndex = await readIndex(projDir);
		expect(projIndex?.entries.map((e) => [e.name, e.domain, e.domainEngine])).toEqual([
			["atac-peak-qc", "genomics", "laya-local"],
		]);
		const dirMd = await readFile(directorySkillFile(projDir), "utf8");
		expect(dirMd).toContain("| genomics |");
		expect(dirMd).toContain("| 1 |");
		expect(indexFile(projDir)).toContain("projects");
		// Discovery must load the project directory for that cwd, and the global one elsewhere.
		expect(directorySkillRoot(indexDir, projectCwd)).toBe(join(projDir, "skill"));
		expect(directorySkillRoot(indexDir, "/work/other")).toBe(join(indexDir, "skill"));
		expect(directorySkillRoot(join(indexDir, "missing"))).toBeUndefined();
	});
});

describe("T886 recall telemetry and memory proposal draft", () => {
	it("builds drone-context-recall payload with real Vault knowledgeCount, engine, recallGate, and recallRerank", () => {
		const entry = buildContextRecallEntry({
			projectTags: "project:atac",
			engine: "laya-local",
			recallGate: {
				needVault: true,
				needSessionRecall: false,
				needTemporal: false,
				confidences: { needVault: 0.94, needSessionRecall: 0.88, needTemporal: 0.91 },
			},
			recallRerank: { totalCandidates: 3, keptCount: 1, modelConfidence: 0.96, titles: ["Lin2026 ATAC QC"] },
			trace: {
				injectedCandidates: [
					{
						id: "vault-1",
						title: "Lin2026 ATAC QC",
						path: "notes/lin2026-atac-qc.md",
						summary: "FRiP >= 0.25",
						source: "vault",
					},
				],
				userPrompt: "Check ATAC QC cutoffs",
			},
		});
		expect(entry).toMatchObject({
			knowledgeCount: 1,
			engine: "laya-local",
			knowledgeItems: [{ path: "notes/lin2026-atac-qc.md", title: "Lin2026 ATAC QC" }],
			recallGate: { needVault: true },
			recallRerank: { totalCandidates: 3, keptCount: 1, modelConfidence: 0.96 },
		});
		expect(entry).not.toHaveProperty("observationCount");
	});

	it("extracts scrubbed suggestedTitle and suggestedContent for memory-write-gate proposals", () => {
		const draft = extractMemoryProposalDraft(
			"From now on, require FRiP >= 0.25 for all ATAC-seq QC runs. Never use sk-1234567890abcdefghijklmnop in logs.",
			"Understood: enforcing FRiP >= 0.25 as the team ATAC-seq QC threshold.",
		);
		expect(draft.suggestedTitle).toBe(
			"Understood: enforcing FRiP >= 0.25 as the team ATAC-seq QC threshold.",
		);
		expect(draft.suggestedContent).toContain("FRiP >= 0.25");
		expect(draft.suggestedContent).not.toContain("sk-1234567890abcdefghijklmnop");
	});
});
