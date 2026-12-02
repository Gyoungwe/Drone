import type { KbDocument } from "./types";

/** 静态原型示例数据（负责人原型原文）：研究项目与知识库原料。接线后由宿主供数。 */

export const SAMPLE_PROJECTS = ["肝癌免疫微环境", "Nature 返修意见"];

export const SAMPLE_DOCS: KbDocument[] = [
	{
		id: "doc_natmed",
		ext: "PDF",
		title:
			"Nature Medicine (2025) · Spatial transcriptomics reveals TOX+ exhausted CD8+ T cell niches in HCC",
		meta: "PMID: 39812410 · 18 页 · 蜻蜓已精读",
		wikiIds: ["w_tox", "w_cd8", "w_pdcd1"],
		memoryIds: ["m_2"],
		excerpt:
			"第 4 页 Results：在肝癌肿瘤边缘生态位中，TOX 高表达是驱动 CD8+ T 细胞向终末耗竭表型分化的核心转录因子（log2FC > 2.5, FDR < 0.001）。",
		readerSections: [
			{
				page: "Page 1 · Abstract",
				heading: "摘要（Abstract）",
				text: "免疫检查点阻断在肝细胞癌（HCC）中的响应异质性高度依赖肿瘤微环境的空间组织结构。通过对 48 例配对肿瘤与癌旁组织进行单细胞与空间转录组联合测序，我们鉴定出富集于肿瘤侵袭边缘的 [[TOX]]+ 终末耗竭 [[CD8+ T 细胞耗竭轴]] 生态位。",
			},
			{
				page: "Page 4 · Results",
				heading: "核心发现：TOX 驱动共抑制受体共表达",
				cited: true,
				text: "在肝癌肿瘤边缘生态位中，[[TOX]] 高表达是驱动 CD8+ T 细胞向终末耗竭表型分化的核心转录因子（log2FC = +2.84, BH FDR < 0.001）。该亚群同步显著上调 [[PDCD1 / LAG3]]，并伴随 [[IFN-γ 效应衰减]]（NES = -2.31）。",
			},
			{
				page: "Page 11 · Discussion",
				heading: "临床转化意义",
				text: "联合靶向 [[TOX]] 下游表观遗传重塑通路与抗 PD-1 阻断，有望在单药耐药的肝癌亚型中逆转 T 细胞效应功能丧失，为生物标志物分层提供直接依据。",
			},
		],
	},
	{
		id: "doc_gse",
		ext: "H5AD",
		title: "GSE214092_HCC_48paired_raw.h5ad",
		meta: "21,408 基因 × 48 例配对样本 · Lab Drive 挂载",
		wikiIds: ["w_gse", "w_s07", "w_cd8"],
		memoryIds: ["m_1", "m_2"],
		excerpt:
			"质控报告第 7 行：S07_Tumor 样本线粒体基因占比为 24.8%，超出肝癌单细胞常规阈值（< 15%），已确认剔除。",
		anndata: {
			dims: "142,680 cells × 21,408 genes",
			samples: "48 paired (47 passed QC)",
			layers: "counts, log1p_norm, harmony_pca",
			qcRule: "mt_pct < 15% & nFeature > 500",
			notes: [
				{
					page: "QC Report · Line 7",
					heading: "质控异常拦截说明",
					cited: true,
					text: "在 [[GSE214092 队列]] 预处理阶段，样本 [[S07_Tumor 质控剔除]] 检出线粒体基因占比 24.8%（阈值 < 15%），且捕获基因中位数偏低（nFeature = 1,408），已确认为低质量样本并从下游 [[CD8+ T 细胞耗竭轴]] 聚类中移除。",
				},
				{
					page: "AnnData · obs / var 索引",
					heading: "保留矩阵结构摘要",
					text: "剔除异常样本后保留 47 例肿瘤/癌旁配对样本，经 Harmony（theta = 2.0）校正测序泳道批次效应后，轮廓系数提升至 0.84，可直接用于 DESeq2 伪批量配对检验。",
				},
			],
		},
	},
	{
		id: "doc_meta",
		ext: "CSV",
		title: "sample_metadata_48patients.csv",
		meta: "48 行 × 12 列 · 含分期与免疫治疗响应分组",
		wikiIds: ["w_gse", "w_s07"],
		memoryIds: ["m_1"],
		excerpt: "包含 Patient_ID、Tissue_Type（Tumor / Adjacent）、Batch_Lane 与 OS_Months 临床随访字段。",
		csvColumns: ["Row", "Sample_ID", "Tissue", "Batch_Lane", "nFeature", "mt_pct", "QC_Status"],
		csvRows: [
			{ vals: ["05", "S05_Tumor", "Tumor", "Lane_1", "3,412", "5.8%", "Pass"] },
			{ vals: ["06", "S06_Tumor", "Tumor", "Lane_2", "3,120", "6.4%", "Pass"] },
			{ vals: ["07", "S07_Tumor", "Tumor", "Lane_2", "1,408", "24.8%", "Excluded (>15%)"], warn: true },
			{ vals: ["08", "S08_Normal", "Adjacent", "Lane_2", "2,890", "5.1%", "Pass"] },
			{ vals: ["09", "S09_Tumor", "Tumor", "Lane_3", "3,265", "7.2%", "Pass"] },
		],
		csvNote: {
			heading: "第 07 行质控标注（S07_Tumor）",
			text: "第 07 行样本 S07_Tumor 线粒体占比达 24.8%，关联决策节点 [[S07_Tumor 质控剔除]] 与数据集 [[GSE214092 队列]]。",
			quote: "sample_metadata_48patients.csv 第 7 行：S07_Tumor 线粒体占比 24.8%（> 15% 阈值），已确认剔除。",
		},
	},
	{
		id: "doc_protocol",
		ext: "MD",
		title: "SOP_肝癌单细胞质控与差异表达规范.md",
		meta: "实验室标准流程 · v2.1",
		wikiIds: ["w_gse", "w_tox"],
		memoryIds: ["m_1", "m_3"],
		excerpt:
			"标准流程规定：Harmony 批次校正后使用 DESeq2 配对检验，显著性阈值为 |log2FC| > 1.0 且 BH FDR < 0.05。",
		readerSections: [
			{
				page: "Section 1 · 样本质控铁律",
				heading: "1. 单细胞与伪批量质控阈值",
				text: "所有肝癌单细胞数据集（包括 [[GSE214092 队列]]）统一执行线粒体基因占比 < 15% 过滤标准；任何样本剔除决策（如 [[S07_Tumor 质控剔除]]）必须保留原始行号并同步写入项目记忆。",
			},
			{
				page: "Section 2 · 差异表达与统计校验",
				heading: "2. 批次校正与多重检验口径",
				cited: true,
				text: "使用 Harmony 进行泳道批次校正，随后构建伪批量矩阵运行 DESeq2 配对检验。显著差异基因阈值固定为 |log2FC| > 1.0 且 Benjamini-Hochberg FDR < 0.05，重点核查 [[TOX]] 与共抑制受体表达趋势。",
			},
			{
				page: "Section 3 · 出版级出图标准",
				heading: "3. 图表与附表交付要求",
				text: "所有最终图表严格遵循 [[Nature 单栏出图规范]]（89mm 单栏 / 183mm 双栏，300 DPI PDF/SVG），脚本摘要必须附带 R/Python 核心包版本与随机种子 set.seed(42)。",
			},
		],
	},
];

/** 「+ 导入资料」在静态原型里导入的示例文献（id 由调用方生成）。 */
export function sampleImportedDoc(id: string): KbDocument {
	return {
		id,
		ext: "PDF",
		title: "Cell (2026) · Epigenetic exhaustion checkpoints in liver cancer immunotherapy",
		meta: "PMID: 40128933 · 22 页 · 刚刚导入",
		wikiIds: ["w_tox", "w_pdcd1"],
		memoryIds: [],
		excerpt: "全基因组 CRISPR 筛选证实抑制 TOX 可逆转肝癌 CD8+ T 细胞耗竭表型。",
		readerSections: [
			{
				page: "Page 1 · Highlights",
				heading: "研究亮点（Highlights）",
				cited: true,
				text: "全基因组 CRISPR 筛选证实，靶向抑制 [[TOX]] 可逆转肝癌浸润 CD8+ T 细胞的终末耗竭表型，并下调 [[PDCD1 / LAG3]] 表达水平。",
			},
		],
	};
}
