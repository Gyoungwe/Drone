import { describe, expect, it } from "vitest";
import {
	BIOCONTEXT_DIRECTIONS,
	BIOCONTEXT_OFFLINE_TOP_12,
	classifyBioContextDirection,
} from "./biocontext-classifier";

const REPRESENTATIVE_CASES = [
	{
		input: { identifier: "gwas-catalog/mcp", name: "GWAS Catalog", description: "Variant associations" },
		expected: "genomics",
	},
	{
		input: { identifier: "FlyBase/flybase-mcp", name: "FlyBase", description: "Drosophila genes" },
		expected: "genomics",
	},
	{
		input: { identifier: "YosefLab/scvi-tools-mcp", name: "scvi-tools", description: "Single-cell RNA" },
		expected: "single-cell",
	},
	{
		input: { identifier: "biocontext-ai/anndata-mcp", name: "AnnData", description: "h5ad scverse" },
		expected: "single-cell",
	},
	{
		input: {
			identifier: "cyanheads/pubmed-mcp-server",
			name: "PubMed MCP",
			description: "Biomedical literature and clinical trials",
		},
		expected: "literature-clinical",
	},
	{
		input: {
			identifier: "openfda/mcp",
			name: "openFDA Pharmacovigilance",
			description: "FDA adverse event reports",
		},
		expected: "literature-clinical",
	},
	{
		input: { identifier: "InterPro/mcp-server", name: "InterPro", description: "Protein domains" },
		expected: "protein-drug",
	},
	{
		input: {
			identifier: "mims-harvard/ToolUniverse",
			name: "ToolUniverse",
			description: "Drug discovery and protein pharmacology",
		},
		expected: "protein-drug",
	},
	{
		input: { identifier: "EBISPOT/ols4", name: "OLS4", description: "Biomedical ontology lookup" },
		expected: "pathway-kg",
	},
	{
		input: {
			identifier: "meringlab/string-mcp",
			name: "STRING DB",
			description: "Protein interactome and Reactome pathway network",
		},
		expected: "pathway-kg",
	},
	{
		input: {
			identifier: "royerlab/napari-mcp",
			name: "Napari",
			description: "Microscopy image-analysis",
		},
		expected: "imaging-workflow",
	},
	{
		input: {
			identifier: "nextflow/workflow-mcp",
			name: "Nextflow Pipelines",
			description: "Reproducible workflow protocol execution",
		},
		expected: "imaging-workflow",
	},
] as const;

describe("biocontext-classifier", () => {
	it("defines all 6 biomedical research directions with zh/en labels", () => {
		expect(BIOCONTEXT_DIRECTIONS.map((d) => d.id)).toEqual([
			"genomics",
			"single-cell",
			"literature-clinical",
			"protein-drug",
			"pathway-kg",
			"imaging-workflow",
		]);
		for (const dir of BIOCONTEXT_DIRECTIONS) {
			expect(dir.labelZh.length).toBeGreaterThan(0);
			expect(dir.labelEn.length).toBeGreaterThan(0);
			expect(dir.patterns.length).toBeGreaterThan(0);
		}
	});

	it("classifies representative BioContextAI servers deterministically across all 6 directions", () => {
		for (const { input, expected } of REPRESENTATIVE_CASES) {
			expect(classifyBioContextDirection(input)).toBe(expected);
			expect(classifyBioContextDirection(input)).toBe(expected);
		}
	});

	it("prioritizes primary fields (+3) over description (+1) and falls back to pathway-kg", () => {
		expect(
			classifyBioContextDirection({
				identifier: "acme/anndata-viewer",
				name: "AnnData",
				description: "genomic variant lookup",
			}),
		).toBe("single-cell");
		expect(
			classifyBioContextDirection({
				identifier: "unknown/mystery-tool",
				name: "Mystery Tool",
				description: "Completely unrelated utility",
			}),
		).toBe("pathway-kg");
	});

	it("ships Offline Top 12 with 2 curated installable seeds per direction", () => {
		expect(BIOCONTEXT_OFFLINE_TOP_12).toHaveLength(12);
		const counts = new Map<string, number>();
		for (const item of BIOCONTEXT_OFFLINE_TOP_12) {
			expect(item.installability).toBe("installable");
			expect(item.defaultExposure).toBe("deferred");
			expect(classifyBioContextDirection(item)).toBe(item.direction);
			counts.set(item.direction, (counts.get(item.direction) ?? 0) + 1);
		}
		for (const dir of BIOCONTEXT_DIRECTIONS) {
			expect(counts.get(dir.id)).toBe(2);
		}
	});
});
