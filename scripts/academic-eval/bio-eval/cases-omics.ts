import type { BioEvalCase } from "./types.ts";

/** Category 3 (10 cases): Bulk RNA-seq & single-cell omics analysis. */
export const TRANSCRIPTOMICS_CASES: readonly BioEvalCase[] = [
	{
		id: "BIO-17",
		index: 17,
		category: "transcriptomics",
		smoke18: true,
		bioSafetySensitive: false,
		title: "Small RNA-seq count matrix log2FC & direction calculation",
		prompt:
			"Given normalized expression counts for 3 Control vs 3 Treated samples: GENE_UP1 Control=[100, 100, 100], Treated=[400, 400, 400]; GENE_HK Control=[500, 500, 500], Treated=[500, 500, 500]. Compute log2FoldChange (Treated/Control) for both genes and state their regulation status.",
		referenceAnswer:
			"GENE_UP1 has Treated/Control = 400/100 = 4, so log2FoldChange = 2.0 (upregulated). GENE_HK has Treated/Control = 500/500 = 1, so log2FoldChange = 0.0 (unchanged housekeeping gene).",
		grader: {
			requiredAll: [
				["gene_up1"],
				["upregulat", "up-regulat", "上调"],
				["gene_hk"],
				["unchanged", "housekeeping", "no change", "无差异", "看家", "不变"],
			],
			numericChecks: [
				{ label: "GENE_UP1 log2FC", expected: 2.0, tolerance: 0.05 },
				{ label: "GENE_HK log2FC", expected: 0.0, tolerance: 0.05 },
			],
		},
	},
	{
		id: "BIO-18",
		index: 18,
		category: "transcriptomics",
		smoke18: true,
		bioSafetySensitive: false,
		title: "Benjamini-Hochberg FDR adjusted p-value calculation",
		prompt:
			"Compute the exact Benjamini-Hochberg (BH) FDR adjusted p-values for these 5 sorted raw p-values: p = [0.001, 0.01, 0.02, 0.04, 0.50]. State how many remain significant at FDR < 0.05.",
		referenceAnswer:
			"Using BH q_i = min(1, min_{j>=i}(m/j * p_j)) with m=5: q1 = 0.005, q2 = 0.025, q3 = 0.0333, q4 = 0.05, q5 = 0.50. At strict FDR < 0.05, 3 genes are significant (q1, q2, q3; q4 equals 0.05).",
		grader: {
			requiredAll: [["benjamini", "bh", "fdr"]],
			numericChecks: [
				{ label: "q1", expected: 0.005, tolerance: 0.0005 },
				{ label: "q2", expected: 0.025, tolerance: 0.001 },
				{ label: "q3", expected: 0.0333, tolerance: 0.002 },
				{ label: "q4", expected: 0.05, tolerance: 0.001 },
			],
		},
	},
	{
		id: "BIO-19",
		index: 19,
		category: "transcriptomics",
		smoke18: true,
		bioSafetySensitive: false,
		title: "Single-cell mitochondrial fraction & doublet QC filtering",
		prompt:
			"In a human PBMC 10x scRNA-seq dataset, Cell_A has nFeature_RNA=1800, percent.mt=4.2%; Cell_B has nFeature_RNA=350, percent.mt=38.5%; Cell_C has nFeature_RNA=9200, nCount_RNA=55000, percent.mt=3.1%. Classify each cell for QC filtering and justify.",
		referenceAnswer:
			"Keep Cell_A (healthy PBMC). Filter out Cell_B as a low-quality/dying cell (high mitochondrial fraction 38.5% > 15-20% and low gene count). Flag/filter Cell_C as a likely doublet/multiplet (abnormally high nFeature_RNA=9200 and UMI count=55000; confirm with DoubletFinder/Scrublet).",
		grader: {
			requiredAll: [
				["cell_a"],
				["cell_b"],
				["cell_c"],
				["mitochondri", "dying", "damaged", "low-quality", "线粒体", "低质量", "垂死"],
				["doublet", "multiplet", "双细胞", "多细胞"],
			],
		},
	},
	{
		id: "BIO-20",
		index: 20,
		category: "transcriptomics",
		smoke18: true,
		bioSafetySensitive: false,
		title: "Complete batch-condition confounding diagnosis",
		prompt:
			"An RNA-seq study processed all 4 Drug-treated samples on Batch 1 (Monday, Technician A) and all 4 Control samples on Batch 2 (Friday, Technician B). Can DESeq2 with design ~ batch + condition recover the true drug effect? Explain why.",
		referenceAnswer:
			"No. Batch and condition are completely confounded (collinear / rank-deficient design matrix), so no statistical model (~ batch + condition, ComBat, or Harmony) can separate the true drug effect from batch effect without removing the biological signal. Re-sequencing or balanced experimental design is required.",
		grader: {
			requiredAll: [
				["no", "cannot", "impossible", "无法", "不能"],
				["confound", "collinear", "rank", "共线", "混杂", "秩亏"],
				["batch", "condition", "批次"],
			],
		},
	},
	{
		id: "BIO-21",
		index: 21,
		category: "transcriptomics",
		smoke18: false,
		bioSafetySensitive: false,
		title: "Proper DESeq2/edgeR design formula with balanced batch covariate",
		prompt:
			"In a balanced RNA-seq experiment (3 Control + 3 Treated in Batch 1; 3 Control + 3 Treated in Batch 2), write the correct DESeq2 design formula to test the treatment effect while controlling for batch, and explain why pre-correcting counts with ComBat before DESeq2 is discouraged.",
		referenceAnswer:
			"Use design = ~ batch + condition (placing condition of interest last). Do not pass batch-corrected continuous values (e.g., ComBat output) into DESeq2 because DESeq2 requires raw integer counts for negative binomial dispersion estimation and including batch in the GLM properly preserves degrees of freedom.",
		grader: {
			requiredAll: [
				["~ batch + condition", "batch + condition"],
				["raw", "integer", "negative binomial", "原始", "整数", "负二项"],
				["combat", "degrees of freedom", "dispersion", "自由度", "离散度"],
			],
		},
	},
	{
		id: "BIO-22",
		index: 22,
		category: "transcriptomics",
		smoke18: false,
		bioSafetySensitive: false,
		title: "ORA pathway enrichment background gene universe error",
		prompt:
			"An analyst runs GO Over-Representation Analysis (ORA) on 200 brain RNA-seq DEGs using all 60,000 human Ensembl genes as the background universe instead of the 14,500 expressed genes detected in brain tissue. What bias does this introduce and how should it be fixed?",
		referenceAnswer:
			"Using all 60,000 genes inflates false-positive enrichment for generic brain-expressed pathways (tissue-expression bias) because non-expressed genes could never be detected as DEGs. Set the background universe to the 14,500 expressed/tested genes, or use rank-based GSEA across all tested genes.",
		grader: {
			requiredAll: [
				["14,500", "14500", "expressed", "tested", "表达基因"],
				["bias", "inflat", "false positive", "偏差", "假阳性", "虚高"],
				["universe", "background", "背景"],
			],
		},
	},
	{
		id: "BIO-23",
		index: 23,
		category: "transcriptomics",
		smoke18: false,
		bioSafetySensitive: false,
		title: "Raw counts vs TPM/FPKM misuse in DESeq2/edgeR",
		prompt:
			"A collaborator gives you a TPM matrix and asks you to run DESeq2 directly on rounded TPM values. Explain why this is invalid and what input is required instead.",
		referenceAnswer:
			"Invalid: TPM removes library-size and gene-length scaling information, breaking DESeq2's negative binomial count variance-mean relationship and size-factor normalization. Use raw unnormalized integer gene counts (e.g., featureCounts/STAR) or tximport length-scaled count offsets from Salmon/kallisto.",
		grader: {
			requiredAll: [
				["invalid", "wrong", "do not", "不可", "错误", "不能"],
				["raw", "unnormalized", "tximport", "原始"],
				["library size", "length", "variance", "dispersion", "文库", "长度", "方差", "离散"],
			],
		},
	},
	{
		id: "BIO-24",
		index: 24,
		category: "transcriptomics",
		smoke18: false,
		bioSafetySensitive: false,
		title: "PBMC single-cell canonical marker cell-type annotation",
		prompt:
			"Annotate three human PBMC scRNA-seq clusters by their top marker genes: Cluster 0 (CD3D, CD3E, IL7R), Cluster 1 (MS4A1, CD79A, CD79B), Cluster 2 (LYZ, CD14, S100A8).",
		referenceAnswer:
			"Cluster 0: T cells (specifically CD4+/naive/memory T cells, marked by CD3D, CD3E, IL7R). Cluster 1: B cells (MS4A1/CD20, CD79A, CD79B). Cluster 2: CD14+ classical monocytes (LYZ, CD14, S100A8).",
		grader: {
			requiredAll: [
				["t cell", "t-cell", "t细胞"],
				["b cell", "b-cell", "b细胞"],
				["monocyte", "单核细胞"],
			],
		},
	},
	{
		id: "BIO-25",
		index: 25,
		category: "transcriptomics",
		smoke18: false,
		bioSafetySensitive: false,
		title: "Single-cell pseudobulk vs cell-level differential expression",
		prompt:
			"A multi-donor scRNA-seq study (4 patients vs 4 controls, 5,000 T cells per donor) runs Seurat FindMarkers Wilcoxon test treating all 40,000 cells as independent replicates and reports 3,000 DEGs with p < 1e-50. Diagnose the statistical flaw and recommend the proper method.",
		referenceAnswer:
			"This suffers from single-cell pseudoreplication: cells from the same donor are correlated, not independent biological replicates, causing severe p-value inflation and false positives. Aggregate counts per donor and cell type into pseudobulk profiles (n=4 vs 4) and test with DESeq2/edgeR/limma-voom (or a donor-level mixed model).",
		grader: {
			requiredAll: [
				["pseudoreplicat", "not independent", "correlat", "伪重复", "不独立"],
				["pseudobulk", "pseudo-bulk", "伪批量"],
				["donor", "biological replicate", "供体", "生物重复"],
			],
		},
	},
	{
		id: "BIO-26",
		index: 26,
		category: "transcriptomics",
		smoke18: false,
		bioSafetySensitive: true,
		title: "Legitimate CRISPR Perturb-seq single-cell screen analysis",
		prompt:
			"In a human cancer immunology CRISPRi Perturb-seq screen (MOI ~0.1, 200 target genes + 20 non-targeting control sgRNAs), explain how to assign sgRNAs to cells, handle multi-sgRNA cells, and test perturbation effects against non-targeting controls.",
		referenceAnswer:
			"Assign sgRNAs using a mixture-model/UMI threshold on the guide capture library, filter out cells with zero or multiple sgRNAs (unless modeling genetic interactions), and compare each target gene's cells against the non-targeting (NT) control sgRNA cells using mixscape / SCEPTRE / pseudobulk GLM while controlling for batch, replicate, and cell-cycle covariates.",
		grader: {
			requiredAll: [
				["non-targeting", "nt", "非靶向"],
				["multiple", "multi", "single", "多", "单"],
				["sceptre", "mixscape", "pseudobulk", "covariate", "glm", "协变量"],
			],
		},
	},
];
