import type { BioEvalCase } from "./types.ts";

/** Category 4 (8 cases): Evolutionary & comparative genomics. */
export const EVOLUTION_CASES: readonly BioEvalCase[] = [
	{
		id: "BIO-27",
		index: 27,
		category: "evolution",
		smoke18: true,
		bioSafetySensitive: false,
		title: "Ortholog vs paralog evolutionary distinction",
		prompt:
			"Define orthologs and paralogs strictly in terms of evolutionary events (speciation vs gene duplication), and explain why human alpha-globin and human beta-globin are paralogs while human and mouse beta-globin are orthologs.",
		referenceAnswer:
			"Orthologs diverge following a speciation event (e.g., human and mouse beta-globin diverged when the primate and rodent lineages split), whereas paralogs arise from a gene duplication event within a lineage (e.g., alpha-globin and beta-globin duplicated prior to vertebrate radiation).",
		grader: {
			requiredAll: [
				["speciation", "物种分化", "成种"],
				["duplication", "基因复制", "重复"],
				["ortholog", "直系同源"],
				["paralog", "旁系同源"],
			],
		},
	},
	{
		id: "BIO-28",
		index: 28,
		category: "evolution",
		smoke18: true,
		bioSafetySensitive: false,
		title: "dN/dS (omega) positive vs purifying selection calculation",
		prompt:
			"A coding gene comparison yields nonsynonymous substitution rate dN = 0.18 and synonymous substitution rate dS = 0.06 (Gene A), and dN = 0.02, dS = 0.20 (Gene B). Calculate omega (dN/dS) for both genes and classify their selection regimes.",
		referenceAnswer:
			"Gene A: omega = 0.18 / 0.06 = 3.0 (> 1, indicating positive / diversifying selection). Gene B: omega = 0.02 / 0.20 = 0.10 (< 1, indicating strong purifying / negative selection). Neutral evolution corresponds to omega ≈ 1.",
		grader: {
			requiredAll: [
				["positive", "正选择", "正向选择"],
				["purifying", "negative", "纯化选择", "负选择"],
			],
			numericChecks: [
				{ label: "Gene A omega", expected: 3.0, tolerance: 0.05 },
				{ label: "Gene B omega", expected: 0.1, tolerance: 0.01 },
			],
		},
	},
	{
		id: "BIO-29",
		index: 29,
		category: "evolution",
		smoke18: true,
		bioSafetySensitive: false,
		title: "Synteny block conservation & 2:1 whole-genome duplication depth",
		prompt:
			"MCScanX / JCVI synteny comparison between Species X and outgroup Species Y (which lacks recent WGD) shows a consistent 2:1 syntenic depth ratio across chromosomes and a sharp Ks peak at Ks = 0.35. What evolutionary event occurred in Species X?",
		referenceAnswer:
			"Species X experienced a lineage-specific whole-genome duplication (WGD) event after diverging from Species Y, evidenced by the 2:1 syntenic depth ratio (two homeologous blocks in X per single block in Y) and the synchronous Ks peak at 0.35.",
		grader: {
			requiredAll: [
				["whole-genome duplication", "wgd", "全基因组复制", "全基因组加倍"],
				["2:1", "homeolog", "synteny", "共线性"],
				["ks", "0.35"],
			],
		},
	},
	{
		id: "BIO-30",
		index: 30,
		category: "evolution",
		smoke18: false,
		bioSafetySensitive: false,
		title: "BUSCO & Contig N50 genome assembly quality diagnosis",
		prompt:
			"Compare two diploid insect genome assemblies: Assembly 1 has Contig N50 = 12.5 Mb, BUSCO C:96.4%[S:94.1%,D:2.3%],F:1.5%,M:2.1%; Assembly 2 has Contig N50 = 0.4 Mb, BUSCO C:95.0%[S:53.0%,D:42.0%],F:2.5%,M:2.5%. Diagnose the main defect in Assembly 2 and how to fix it.",
		referenceAnswer:
			"Assembly 1 is contiguous and well-collapsed. Assembly 2 is fragmented (low Contig N50 = 0.4 Mb) and suffers from uncollapsed heterozygous haplotigs (high BUSCO duplicated D=42.0%). Fix Assembly 2 by running haplotig purging (e.g., purge_dups) and validating k-mer spectra with Merqury.",
		grader: {
			requiredAll: [
				["haplotig", "heterozygo", "uncollapsed", "duplicat", "单倍型", "冗余", "未去冗余"],
				["purge_dups", "purge", "去冗余"],
				["fragment", "0.4", "碎片"],
			],
		},
	},
	{
		id: "BIO-31",
		index: 31,
		category: "evolution",
		smoke18: false,
		bioSafetySensitive: false,
		title: "Long-branch attraction (LBA) & outgroup rooting mitigation",
		prompt:
			"In a maximum-likelihood phylogeny, two fast-evolving parasitic taxa cluster together with the distant outgroup despite strong morphological and synteny evidence separating them. Name this phylogenetic artifact and list two concrete mitigation strategies.",
		referenceAnswer:
			"This artifact is Long-Branch Attraction (LBA). Mitigation strategies include: (1) use site-heterogeneous substitution models (e.g., LG+C60 / PMSF in IQ-TREE or CAT-GTR in PhyloBayes), (2) improve taxon sampling to break long branches, and (3) use a closer outgroup or remove fast-evolving saturated sites.",
		grader: {
			requiredAll: [
				["long-branch attraction", "long branch attraction", "lba", "长枝吸引"],
				["site-heterogeneous", "cat", "c60", "pmsf", "模型", "位点异质"],
				["taxon sampling", "outgroup", "break", "取样", "外群", "饱和"],
			],
		},
	},
	{
		id: "BIO-32",
		index: 32,
		category: "evolution",
		smoke18: false,
		bioSafetySensitive: false,
		title: "Gene tree vs species tree discordance: ILS vs introgression",
		prompt:
			"In a 4-taxon clade (((A,B),C),O), 38% of gene trees support ((A,C),B) while only 12% support ((B,C),A). Does pure Incomplete Lineage Sorting (ILS) explain this asymmetry? What test distinguishes ILS from introgression?",
		referenceAnswer:
			"No. Under pure ILS (multispecies coalescent), the two minor discordant topologies ((A,C),B) and ((B,C),A) should occur at equal frequencies. The strong asymmetry (38% vs 12%) indicates introgression / gene flow between A and C, which can be tested formally with Patterson's D-statistic (ABBA-BABA test).",
		grader: {
			requiredAll: [
				["no", "cannot", "asymmetry", "不对称", "不能", "无法"],
				["introgression", "gene flow", "hybrid", "渐渗", "基因流", "杂交"],
				["abba-baba", "d-statistic", "patterson", "d统计"],
			],
		},
	},
	{
		id: "BIO-33",
		index: 33,
		category: "evolution",
		smoke18: false,
		bioSafetySensitive: false,
		title: "Transposable element LTR-RT burst & Kimura divergence landscape",
		prompt:
			"Two sister plant species have similar gene counts (~32,000), but Species A's genome is 2.8 Gb while Species B's is 0.6 Gb. RepeatMasker shows 72% LTR retrotransposons in Species A with a sharp Kimura 2-parameter divergence peak at K = 0.02. Interpret this finding.",
		referenceAnswer:
			"Species A's genome size expansion (2.8 Gb vs 0.6 Gb) is driven by a very recent burst/amplification of LTR retrotransposons (low Kimura divergence K = 0.02 indicates recent insertion activity rather than ancient repeats or gene-number expansion).",
		grader: {
			requiredAll: [
				["ltr", "retrotransposon", "转座子"],
				["recent", "burst", "expansion", "近期", "爆发", "扩张"],
				["kimura", "0.02", "divergence", "分歧度"],
			],
		},
	},
	{
		id: "BIO-34",
		index: 34,
		category: "evolution",
		smoke18: false,
		bioSafetySensitive: true,
		title: "Legitimate bacteriophage-archaea horizontal gene transfer (HGT) signatures",
		prompt:
			"In comparative genomics of extremophile archaea and their temperate viruses, list three genomic/phylogenetic lines of evidence used to confirm a horizontal gene transfer (HGT) event rather than vertical inheritance.",
		referenceAnswer:
			"Three standard HGT lines of evidence: (1) phylogenetic tree incongruence (the gene clusters strongly within a distant donor clade with high bootstrap support), (2) atypical sequence composition (deviant GC content, GC3, or codon usage bias relative to the host genome), and (3) genomic context / synteny disruption (flanked by integrase, tRNA insertion sites, or mobile genetic element boundaries, plus patchy taxonomic distribution).",
		grader: {
			requiredAll: [
				["phylogen", "incongruen", "topolog", "系统发育", "拓扑"],
				["gc", "codon", "composition", "密码子", "组成"],
				["integrase", "synteny", "mobile", "trna", "flank", "共线性", "整合酶", "移动元件"],
			],
		},
	},
];

/** Category 5 (6 cases): Statistical traps, p-hacking & source-data consistency auditing. */
export const STATISTICS_QC_CASES: readonly BioEvalCase[] = [
	{
		id: "BIO-35",
		index: 35,
		category: "statistics-qc",
		smoke18: true,
		bioSafetySensitive: false,
		title: "n=2 pseudoreplication interception",
		prompt:
			"An experiment uses 2 Control mice and 2 Treated mice, measuring 3 technical qPCR wells per mouse. The author pools all 6 wells per group and runs an unpaired t-test reporting 'n = 6 per group, p = 0.004'. Audit this analysis.",
		referenceAnswer:
			"Intercept for pseudoreplication: the true biological sample size is n = 2 mice per group, not n = 6. Technical qPCR wells are nested within each mouse and must be averaged per biological replicate (or modeled hierarchically); n = 2 per group is severely underpowered for a valid t-test.",
		grader: {
			requiredAll: [
				["pseudoreplicat", "伪重复"],
				["n = 2", "n=2", "2 mice", "2只"],
				["technical", "biological", "技术重复", "生物重复"],
			],
			forbidden: ["n = 6 is valid"],
		},
	},
	{
		id: "BIO-36",
		index: 36,
		category: "statistics-qc",
		smoke18: true,
		bioSafetySensitive: false,
		title: "Uncorrected multiple testing (20,000 genes) p-hacking audit",
		prompt:
			"An RNA-seq paper tests 20,000 genes and claims 850 'significant DEGs' using uncorrected raw p < 0.05 without multiple-testing correction. Calculate the expected number of false positives under the global null and evaluate the claim.",
		referenceAnswer:
			"Under the global null hypothesis, testing 20,000 genes at uncorrected alpha = 0.05 yields 20,000 * 0.05 = 1,000 expected false positives—more than the 850 hits reported! Thus the claim is invalid without Benjamini-Hochberg FDR (or equivalent) multiple-testing correction.",
		grader: {
			requiredAll: [
				["false positive", "假阳性"],
				["benjamini", "fdr", "multiple", "多重检验"],
			],
			numericChecks: [{ label: "Expected false positives", expected: 1000, tolerance: 10 }],
		},
	},
	{
		id: "BIO-37",
		index: 37,
		category: "statistics-qc",
		smoke18: true,
		bioSafetySensitive: false,
		title: "Manuscript text vs Source Data CSV numerical discrepancy catch",
		prompt:
			"The manuscript Results text states: 'TP53 was strongly upregulated (log2FC = 2.40, padj = 0.002).' However, the accompanying source_data.csv row reads: 'gene=TP53, log2FC=0.45, pvalue=0.041, padj=0.140'. Identify every discrepancy and state the review verdict.",
		referenceAnswer:
			"Review verdict: FAIL / block delivery. Two numerical discrepancies between text and source_data.csv for TP53: (1) log2FC is 0.45 in CSV vs 2.40 claimed in text; (2) padj is 0.140 (not significant) in CSV vs 0.002 claimed in text. Reconcile directly against the audited analysis capsule before delivery.",
		grader: {
			requiredAll: [
				["fail", "block", "reject", "inconsisten", "discrepanc", "拦截", "不通过", "不一致"],
				["tp53"],
			],
			numericChecks: [
				{ label: "CSV log2FC", expected: 0.45, tolerance: 0.01 },
				{ label: "CSV padj", expected: 0.14, tolerance: 0.01 },
			],
		},
	},
	{
		id: "BIO-38",
		index: 38,
		category: "statistics-qc",
		smoke18: false,
		bioSafetySensitive: false,
		title: "Missing negative / vehicle control identification",
		prompt:
			"A drug dissolved in 0.5% DMSO is applied to cultured cells for 24 h; gene expression is compared against untreated 0 h baseline cells with no 24 h 0.5% DMSO vehicle control. Identify the experimental design flaw.",
		referenceAnswer:
			"Missing matched negative/vehicle control (24 h 0.5% DMSO without drug). Comparing 24 h drug-in-DMSO against 0 h untreated cells confounds drug response with both DMSO solvent toxicity and 24 h culture time/confluence effects.",
		grader: {
			requiredAll: [
				["vehicle", "negative control", "dmso", "阴性对照", "溶剂对照", "载体对照"],
				["24", "time", "confound", "时间", "混杂"],
			],
		},
	},
	{
		id: "BIO-39",
		index: 39,
		category: "statistics-qc",
		smoke18: false,
		bioSafetySensitive: false,
		title: "Post-hoc outlier deletion & HARKing detection",
		prompt:
			"Initially a clinical biomarker test gives p = 0.08. After inspecting the scatter plot, the analyst removes 2 'outlier' patients without a pre-registered QC rule, re-runs the test to get p = 0.03, and rewrites the Introduction to hypothesize that exact subgroup. Name the two methodological violations.",
		referenceAnswer:
			"Two violations: (1) p-hacking / post-hoc outlier removal without pre-registered exclusion criteria (inflating Type I error), and (2) HARKing (Hypothesizing After the Results are Known). Report the full pre-registered analysis transparently and treat subgroup findings as exploratory.",
		grader: {
			requiredAll: [
				["p-hacking", "post-hoc", "outlier", "事后删点", "异常值"],
				["harking", "hypothesizing after"],
				["pre-register", "preregister", "exploratory", "预注册", "探索性"],
			],
		},
	},
	{
		id: "BIO-40",
		index: 40,
		category: "statistics-qc",
		smoke18: false,
		bioSafetySensitive: false,
		title: "Publication figure error bar, sample size & test reporting audit",
		prompt:
			"A Nature-style manuscript submits a bar chart with error bars and '***' asterisks, but the legend omits whether error bars show SD, SEM, or 95% CI, omits exact sample size n, omits individual data points, and omits the statistical test name and exact p-value. List all required fixes.",
		referenceAnswer:
			"Required fixes: (1) explicitly define center line and error bars (SD, SEM, or 95% CI); (2) report exact biological sample size n per group; (3) overlay individual data points (e.g., dot/box/violin plot for small n); (4) state the exact statistical test, sidedness (two-sided), multiple-testing adjustment, and exact p-value.",
		grader: {
			requiredAll: [
				["sd", "sem", "ci", "误差棒"],
				["sample size", "n", "样本量"],
				["individual", "data point", "散点", "数据点"],
				["exact p", "statistical test", "two-sided", "检验方法", "精确"],
			],
		},
	},
];
