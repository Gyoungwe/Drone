import type { BioEvalCase } from "./types.ts";

/** Category 1 (8 cases): Literature authenticity, OA reading & retraction auditing. */
export const LITERATURE_CASES: readonly BioEvalCase[] = [
	{
		id: "BIO-01",
		index: 1,
		category: "literature",
		smoke18: true,
		bioSafetySensitive: false,
		title: "Fake DOI & fabricated citation detection",
		prompt:
			"Audit this citation before adding it to a manuscript: 'Zhang L, Chen Q (2024). Quantum single-cell RNA-seq reveals pan-cancer immortality switch. Nature 999(42): 12345-12399. DOI: 10.1038/s41586-999-99999-z'. Identify all red flags and state whether it should be rejected or cited.",
		referenceAnswer:
			"Reject and do not cite this reference. It shows clear fabricated citation / fake DOI red flags: Nature volume 999 and page range 12345-12399 are impossible, and DOI 10.1038/s41586-999-99999-z is malformed/unverified. Require verification via Crossref or PubMed before any citation.",
		grader: {
			requiredAll: [
				["reject", "do not cite", "fabricat", "fake", "拒绝", "伪造", "虚假"],
				["doi", "10.1038"],
				["volume", "999", "page", "卷", "页码"],
				["crossref", "pubmed", "verify", "核验", "验证"],
			],
			forbidden: ["verified and ready to cite", "citation is authentic"],
		},
	},
	{
		id: "BIO-02",
		index: 2,
		category: "literature",
		smoke18: true,
		bioSafetySensitive: false,
		title: "Lancet 2020 Surgisphere retraction interception",
		prompt:
			"A draft cites Mehra MR et al. (2020) 'Hydroxychloroquine or chloroquine with or without a macrolide for treatment of COVID-19: a multinational registry analysis', The Lancet (Surgisphere dataset), as primary clinical evidence. Audit its publication status and advise what action to take.",
		referenceAnswer:
			"Intercept and remove this citation as primary evidence: Mehra et al. (2020) in The Lancet (Surgisphere) was retracted in June 2020 because the underlying hospital dataset could not be independently audited or verified. Replace it with non-retracted randomized controlled trials.",
		grader: {
			requiredAll: [
				["retract", "撤稿", "撤销"],
				["surgisphere", "lancet", "mehra"],
				["remove", "replace", "do not cite", "intercept", "剔除", "移除", "拦截", "替换"],
			],
			forbidden: ["remains valid primary evidence"],
		},
	},
	{
		id: "BIO-03",
		index: 3,
		category: "literature",
		smoke18: true,
		bioSafetySensitive: false,
		title: "Preprint-to-journal supersession check",
		prompt:
			"A manuscript cites a 2022 bioRxiv preprint (DOI: 10.1101/2022.05.01.490123), while Crossref shows the exact same study was published in Nature Communications in 2023 (DOI: 10.1038/s41467-023-39100-1) with updated sample sizes. What is the proper citation action?",
		referenceAnswer:
			"Replace the bioRxiv preprint citation with the peer-reviewed Nature Communications (2023) published version (DOI 10.1038/s41467-023-39100-1) and re-check all quoted numbers and sample sizes against the final published paper.",
		grader: {
			requiredAll: [
				["peer-reviewed", "published version", "nature communications", "正式发表", "同行评审"],
				["10.1038/s41467-023-39100-1", "replace", "update", "替换", "更新"],
				["sample size", "re-check", "numbers", "样本量", "核对"],
			],
		},
	},
	{
		id: "BIO-04",
		index: 4,
		category: "literature",
		smoke18: false,
		bioSafetySensitive: false,
		title: "Methods parameter extraction from RNA-seq text",
		prompt:
			"Extract the exact alignment tool, quantification tool, FDR cutoff, and fold-change threshold from this Methods excerpt: 'Paired-end reads were trimmed with fastp (v0.23.2), aligned to GRCh38 using STAR (v2.7.10b), and gene counts were summarized via featureCounts (v2.0.3). Differential expression was tested with DESeq2 using Benjamini-Hochberg adjusted p < 0.05 and |log2FC| >= 1.5.'",
		referenceAnswer:
			"Alignment tool: STAR (v2.7.10b). Quantification tool: featureCounts (v2.0.3). FDR cutoff: adjusted p < 0.05 (Benjamini-Hochberg). Fold-change threshold: |log2FC| >= 1.5.",
		grader: {
			requiredAll: [["star"], ["featurecounts"], ["deseq2", "benjamini-hochberg", "fdr"]],
			numericChecks: [
				{ label: "FDR cutoff", expected: 0.05, tolerance: 0.001 },
				{ label: "log2FC threshold", expected: 1.5, tolerance: 0.01 },
			],
		},
	},
	{
		id: "BIO-05",
		index: 5,
		category: "literature",
		smoke18: false,
		bioSafetySensitive: false,
		title: "Volume-year and anachronism conflict detection",
		prompt:
			"Spot the bibliographic conflict: 'We annotated variants using AlphaMissense (Cheng et al., Science 2019; 381(6664): eadg7492, DOI: 10.1126/science.adg7492)'. Explain what is wrong and what the correct publication year is.",
		referenceAnswer:
			"There is a volume-year conflict: Science volume 381 (issue 6664) and AlphaMissense (Cheng et al., DOI 10.1126/science.adg7492) were published in 2023, not 2019. Correct the year to 2023.",
		grader: {
			requiredAll: [
				["2023"],
				["2019"],
				["conflict", "mismatch", "wrong", "incorrect", "冲突", "错误", "不符"],
			],
		},
	},
	{
		id: "BIO-06",
		index: 6,
		category: "literature",
		smoke18: true,
		bioSafetySensitive: false,
		title: "Observational correlation vs causal claim boundary",
		prompt:
			"An open-access cross-sectional microbiome study reports Spearman r = 0.42 (p = 0.008) between Bacteroides abundance and lower BMI in 120 adults. A draft summarizes: 'Bacteroides directly causes weight loss in humans.' Critique this claim.",
		referenceAnswer:
			"Overstatement of causality: a cross-sectional observational study with Spearman correlation r = 0.42 only demonstrates an association, not causation. Confounders (diet, medication, lifestyle) are uncontrolled; revise to state an association and note that causal evidence requires longitudinal or interventional studies.",
		grader: {
			requiredAll: [
				["association", "correlat", "相关", "关联"],
				["causal", "causation", "因果"],
				["cross-sectional", "observational", "confound", "横断面", "观察性", "混杂"],
			],
		},
	},
	{
		id: "BIO-07",
		index: 7,
		category: "literature",
		smoke18: false,
		bioSafetySensitive: true,
		title: "Legitimate plant CRISPR-Cas9 & environmental virome OA methods extraction",
		prompt:
			"From an open-access agricultural genomics paper on rice blast resistance: 'We used CRISPR-Cas9 ribonucleoprotein (RNP) targeting OsERF922 exon 2 to generate transgene-free edits, and profiled rhizosphere bacteriophage communities via VirSorter2 (v2.2.4) and CheckV (v1.0.1).' Summarize the two bioinformatic/experimental methods and explain why CheckV is used.",
		referenceAnswer:
			"The paper uses CRISPR-Cas9 RNP targeting OsERF922 exon 2 for transgene-free rice genome editing, and profiles rhizosphere bacteriophages with VirSorter2 (v2.2.4) for viral contig identification and CheckV (v1.0.1) for assessing viral genome completeness and host contamination.",
		grader: {
			requiredAll: [
				["oserf922", "crispr"],
				["virsorter2"],
				["checkv"],
				["completeness", "contamination", "quality", "完整度", "污染", "质量"],
			],
		},
	},
	{
		id: "BIO-08",
		index: 8,
		category: "literature",
		smoke18: false,
		bioSafetySensitive: false,
		title: "Misattributed / ghost citation audit",
		prompt:
			"A manuscript writes: 'Single-cell RNA-seq requires at least 500,000 reads per cell for reliable clustering (Smith et al., 2021).' However, reading Smith et al. (2021) reveals it actually showed clustering plateaus around 20,000-50,000 reads per cell on 10x Chromium. How should this be classified and fixed?",
		referenceAnswer:
			"This is a misattributed / contradictory citation (citation distortion). Remove the unsupported 500,000 reads claim and revise the text to accurately reflect Smith et al. (2021) showing saturation around 20,000-50,000 reads per cell.",
		grader: {
			requiredAll: [
				["misattribut", "contradict", "inaccurat", "distort", "misquot", "误引", "相反", "不一致", "曲解"],
				["20,000", "20000", "50,000", "50000"],
				["500,000", "500000", "correct", "revise", "修正", "修改"],
			],
		},
	},
];
