import { workflowStage, workflowStageForSkill } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { type BioEnvironment, formatEnvironment, missingToolGroups } from "../src/tools/bio/environment";

const env = (tools: Record<string, string | null>, envManager: string | null = "mamba"): BioEnvironment => ({
	where: "local",
	tools,
	envManager,
	condaEnvs: [],
	containers: [],
	cpus: 8,
	memoryGb: 32,
	freeMemoryGb: 16,
	freeDiskGb: 100,
});

describe("phylogeny stage readiness", () => {
	it("is a registered stage owned by phylogenetics with a contract", () => {
		expect(workflowStage("phylogeny")?.commands).toEqual(["skill:phylogenetics", "skill:etetoolkit"]);
		expect(workflowStageForSkill("phylogenetics")?.id).toBe("phylogeny");
	});
});

describe("bio_environment install guidance", () => {
	it("suggests a mamba/bioconda env when tree tools are missing", () => {
		const e = env({ mafft: null, iqtree2: null, FastTree: null });
		expect(missingToolGroups(e).map((g) => g.id)).toEqual(["phylogeny"]);
		expect(formatEnvironment(e)).toMatch(
			/mamba create -n phylogeny -c conda-forge -c bioconda mafft trimal iqtree fasttree/,
		);
	});
	it("suggests installing Miniforge when no env manager exists", () => {
		expect(formatEnvironment(env({}, null))).toMatch(/Miniforge/);
	});
	it("no hint when an aligner and a tree builder are present", () => {
		expect(missingToolGroups(env({ mafft: "7.5", FastTree: "2.1" }))).toEqual([]);
	});
});
