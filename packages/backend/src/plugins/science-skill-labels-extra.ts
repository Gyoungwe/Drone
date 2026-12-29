export type RawSkillLabelTuple = readonly [
	zhName: string,
	enName: string,
	zhSummary: string,
	enSummary: string,
];

/** Bilingual labels for the 9 Antigravity 1.1.0 parity skills added to Drone's builtin science packs. */
export const EXTRA_SCIENCE_SKILL_LABELS: Readonly<Record<string, RawSkillLabelTuple>> = {
	citation_checker: [
		"引文审计与全文核查",
		"Citation Checker",
		"核验参考文献元数据并对照引用论文原文逐条事实核查论断。",
		"Audit bibliography metadata and fact-check attributed claims against cited full-text PDFs.",
	],
	citation_check_viewer: [
		"引文核验交互视图",
		"Citation Check Viewer",
		"在交互视图中展示引文核验结果、原文高亮证据与审阅状态。",
		"Inspect bibliography discrepancies, claim fact-checks, and manuscript PDF evidence highlights.",
	],
	paper_finder: [
		"合规学术论文获取",
		"Paper Finder",
		"按 DOI/PMID/arXiv 等合规下载开放获取论文全文、图表与补充材料。",
		"Download open-access academic papers, XML/TeX, figures, and supplements via compliant sources.",
	],
	paper_processing: [
		"论文与补充材料分解",
		"Paper Processing",
		"将 PDF、Excel、Word 与压缩包分解为带归一化坐标的文本与图表清单。",
		"Decompose PDFs and supplementary files into structured segments with provenance coordinates.",
	],
	dataset_curator: [
		"文献结构化数据策展",
		"Dataset Curator",
		"从科研文献中按严格 JSON Schema 提取结构化数据并验证原文溯源。",
		"Extract structured data from papers into strict JSON schemas with provenance verification.",
	],
	curated_dataset_viewer: [
		"策展数据集交互视图",
		"Curated Dataset Viewer",
		"在交互表格中筛选排序策展数据、查看原文证据并导出 CSV/Excel。",
		"Inspect curated datasets with source evidence quotes, pipeline progress, and CSV/XLSX export.",
	],
	map_ncbi_taxonomy: [
		"NCBI 物种分类映射",
		"NCBI Taxonomy Mapping",
		"将自由文本物种名称规范映射至标准 NCBI Taxonomy ID。",
		"Map free-text species names to canonical NCBI Taxonomy identifiers.",
	],
	map_uberon: [
		"Uberon 解剖与细胞映射",
		"Uberon & Cell Mapping",
		"将解剖部位与细胞类型自由文本映射至标准 Uberon/CL 本体术语。",
		"Map anatomical locations and cell types to canonical Uberon and Cell Ontology terms.",
	],
	alphagenome_model: [
		"AlphaGenome v2 序列预测",
		"AlphaGenome Model (v2)",
		"运行 AlphaGenome v2 SDK 实时 DNA 序列预测、变异打分、ISM 与单细胞条件分析。",
		"Run live DNA sequence predictions, variant/interval scoring, ISM, and attribution with AlphaGenome v2 SDK.",
	],
};
