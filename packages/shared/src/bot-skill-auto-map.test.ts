import { describe, expect, it } from "vitest";
import {
	ANALYSIS_ON_DEMAND_SKILLS,
	computeAutoMatchedSkillsByBot,
	matchAutoSpecialistBots,
} from "./bot-skill-auto-map";

describe("bot-skill-auto-map", () => {
	it("excludes flowkit, ginkgo-cloud-lab, and lab-engineering skills from analysis preload", () => {
		expect(ANALYSIS_ON_DEMAND_SKILLS.has("flowkit")).toBe(true);
		expect(ANALYSIS_ON_DEMAND_SKILLS.has("ginkgo-cloud-lab")).toBe(true);

		expect(
			matchAutoSpecialistBots({
				name: "flowkit",
				description: "Flow cytometry single-cell analysis toolkit",
				domain: "single-cell-omics",
				repository: "gptomics/bioskills",
			}),
		).toEqual([]);

		expect(
			matchAutoSpecialistBots({
				name: "flowkit",
				description: "Flow cytometry bioinformatics analysis",
			}),
		).toEqual([]);

		expect(
			matchAutoSpecialistBots({
				name: "ginkgo-cloud-lab",
				description: "Submit autonomous wet-lab protocols to Ginkgo Cloud Lab",
				domain: "lab-engineering",
			}),
		).toEqual([]);

		expect(
			matchAutoSpecialistBots({
				name: "opentrons-integration",
				description: "Liquid handling protocol data analysis",
				domain: "lab-engineering",
			}),
		).toEqual([]);

		expect(
			matchAutoSpecialistBots({
				name: "benchling-integration",
				description: "ELN notebook integration",
				domain: "lab-engineering",
			}),
		).toEqual([]);
	});

	it("keeps vertical domains on-demand while retaining core analysis domains", () => {
		for (const verticalDomain of [
			"lab-engineering",
			"imaging-medical",
			"physics-geo-materials",
			"chem-protein-drug",
		]) {
			expect(
				matchAutoSpecialistBots({
					name: `sample-${verticalDomain}`,
					description: "Domain-specific analysis helper",
					domain: verticalDomain,
				}),
			).toEqual([]);
		}

		for (const coreDomain of [
			"single-cell-omics",
			"genomics",
			"stats-ml",
			"data-compute",
			"figures-presentation",
			"bio-databases",
		]) {
			expect(
				matchAutoSpecialistBots({
					name: `sample-${coreDomain}`,
					description: "General analysis helper",
					domain: coreDomain,
				}),
			).toEqual(["analysis"]);
		}
	});
});

describe("bot-skill-auto-map grouping", () => {
	it("computeAutoMatchedSkillsByBot excludes specialist wet-lab skills and preserves other bots", () => {
		const grouped = computeAutoMatchedSkillsByBot([
			{ name: "flowkit", domain: "single-cell-omics", repository: "gptomics/bioskills" },
			{ name: "ginkgo-cloud-lab", domain: "lab-engineering" },
			{ name: "scanpy", domain: "single-cell-omics" },
			{ name: "deseq2", domain: "single-cell-omics" },
			{ name: "nature-figure", domain: "figures-presentation" },
			{ name: "pubmed-search", domain: "literature-web" },
			{ name: "obsidian-notes", domain: "knowledge-base" },
			{ name: "nature-reviewer", domain: "writing-review" },
			{ name: "main-delegate", domain: "data-compute" },
		]);

		expect(grouped.analysis).toEqual(["scanpy", "deseq2", "nature-figure"]);
		expect(grouped.analysis).not.toContain("flowkit");
		expect(grouped.analysis).not.toContain("ginkgo-cloud-lab");
		expect(grouped.analysis).not.toContain("main-delegate");
		expect(grouped.literature).toEqual(["pubmed-search"]);
		expect(grouped.knowledge).toEqual(["obsidian-notes"]);
		expect(grouped.review).toEqual(["nature-reviewer"]);
	});
});
