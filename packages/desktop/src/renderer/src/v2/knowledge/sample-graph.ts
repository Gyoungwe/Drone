import type { KbFileExt, LinkedMemory, WikiEdge, WikiNode } from "./types";

/** 静态原型示例数据（负责人原型原文）：Wiki 概念节点、语义边与已结晶的项目记忆。 */

export const SAMPLE_NODES: WikiNode[] = [
	{
		id: "w_tox",
		slug: "TOX",
		kind: "核心靶标基因",
		tier: "hub",
		tone: "ok",
		x: 385,
		y: 172,
		summary:
			"胸腺细胞选择相关高迁移率族盒蛋白（TOX），调控肿瘤浸润 CD8+ T 细胞表观遗传重塑与终末耗竭维持的核心转录因子。",
		relatedIds: ["w_cd8", "w_pdcd1", "w_gse", "w_ifng"],
		docIds: ["doc_natmed", "doc_protocol"],
		memoryIds: ["m_2"],
		solidified: true,
	},
	{
		id: "w_cd8",
		slug: "CD8+ T 细胞耗竭轴",
		kind: "生物学通路",
		tier: "satellite",
		tone: "ok",
		x: 185,
		y: 132,
		summary: "肝癌微环境中持续抗原刺激诱导的 T 细胞功能失调状态，伴随抑制性受体共表达与效应因子分泌下降。",
		relatedIds: ["w_tox", "w_pdcd1", "w_gse"],
		docIds: ["doc_natmed", "doc_gse"],
		memoryIds: ["m_2"],
		solidified: true,
	},
	{
		id: "w_pdcd1",
		slug: "PDCD1 / LAG3",
		kind: "共抑制受体",
		tier: "satellite",
		tone: "accent",
		x: 590,
		y: 126,
		summary:
			"在 TOX+ 耗竭亚群中同步显著上调的免疫检查点分子（PDCD1 +2.41, LAG3 +2.19），构成联合阻断治疗靶点。",
		relatedIds: ["w_tox", "w_cd8", "w_ifng"],
		docIds: ["doc_natmed"],
		memoryIds: ["m_2"],
		solidified: false,
	},
	{
		id: "w_ifng",
		slug: "IFN-γ 效应衰减",
		kind: "功能表型",
		tier: "satellite",
		tone: "accent",
		x: 615,
		y: 248,
		summary: "终末耗竭态 CD8+ T 细胞中干扰素-γ 响应通路显著下调（NES = -2.31），与免疫治疗耐药高度相关。",
		relatedIds: ["w_tox", "w_pdcd1"],
		docIds: ["doc_natmed"],
		memoryIds: [],
		solidified: false,
	},
	{
		id: "w_gse",
		slug: "GSE214092 队列",
		kind: "测序数据集",
		tier: "hub",
		tone: "ok",
		x: 345,
		y: 318,
		summary: "48 例肝癌肿瘤及癌旁配对单细胞转录组队列，经质控剔除 S07_Tumor 后保留 47 例用于下游差异分析。",
		relatedIds: ["w_s07", "w_cd8", "w_tox", "w_fig"],
		docIds: ["doc_gse", "doc_meta", "doc_protocol"],
		memoryIds: ["m_1", "m_2"],
		solidified: true,
	},
	{
		id: "w_s07",
		slug: "S07_Tumor 质控剔除",
		kind: "质控决策节点",
		tier: "satellite",
		tone: "warn",
		x: 138,
		y: 306,
		summary: "第 7 号肿瘤样本线粒体基因占比达 24.8%（> 15% 阈值），已确认剔除以保障 T 细胞亚群纯度。",
		relatedIds: ["w_gse"],
		docIds: ["doc_gse", "doc_meta"],
		memoryIds: ["m_1"],
		solidified: true,
	},
	{
		id: "w_fig",
		slug: "Nature 单栏出图规范",
		kind: "发表标准",
		tier: "satellite",
		tone: "ok",
		x: 562,
		y: 342,
		summary: "单栏 89mm · 300 DPI 矢量 PDF/SVG，采用色盲友好色板，正文与附表 S3 保留 3 位有效数字。",
		relatedIds: ["w_gse"],
		docIds: ["doc_protocol"],
		memoryIds: ["m_3"],
		solidified: true,
	},
];

export const SAMPLE_EDGES: WikiEdge[] = [
	{ id: "e1", from: "w_tox", to: "w_cd8", rel: "驱动分化", kind: "causal", curve: -26 },
	{ id: "e2", from: "w_tox", to: "w_pdcd1", rel: "转录激活", kind: "causal", curve: -22 },
	{ id: "e3", from: "w_tox", to: "w_ifng", rel: "抑制效应", kind: "causal", curve: 24 },
	{ id: "e4", from: "w_cd8", to: "w_pdcd1", rel: "共表达", kind: "evidence", curve: -34 },
	{ id: "e5", from: "w_gse", to: "w_cd8", rel: "检出亚群", kind: "evidence", curve: -20 },
	{ id: "e6", from: "w_gse", to: "w_tox", rel: "显著上调 +2.8", kind: "causal", curve: 22 },
	{ id: "e7", from: "w_gse", to: "w_s07", rel: "剔除低质样本", kind: "qc", curve: -16 },
	{ id: "e8", from: "w_gse", to: "w_fig", rel: "产出交付", kind: "delivery", curve: 18 },
];

export const SAMPLE_MEMORIES: LinkedMemory[] = [
	{
		id: "m_1",
		category: "质控口径",
		content:
			"GSE214092 质控标准：剔除线粒体基因占比 > 15% 的样本，第 7 号样本 S07_Tumor（mt=24.8%）已确认剔除，保留 47 例。",
		wikiId: "w_s07",
		docId: "doc_gse",
		recalled: 6,
	},
	{
		id: "m_2",
		category: "已确认结论",
		content:
			"DESeq2 配对检验（|log2FC| > 1.0, BH FDR < 0.05）检出 312 个显著差异基因，CD8+ T 细胞耗竭轴核心靶标为 TOX（+2.84）、PDCD1（+2.41）与 LAG3（+2.19）。",
		wikiId: "w_tox",
		docId: "doc_natmed",
		recalled: 4,
	},
	{
		id: "m_3",
		category: "排版规范",
		content:
			"图表默认遵循 Nature 单栏 89mm / 双栏 183mm 规格，导出 300 DPI PDF/SVG，附表 S3 保留 3 位有效数字。",
		wikiId: "w_fig",
		docId: "doc_protocol",
		recalled: 12,
	},
];

/** 原型里新建内容的示例措辞（静态原型阶段与示例数据同属内容，不进 i18n）。 */
export const SAMPLE_COPY = {
	newNodeNames: ["CXCL13+ 生态位", "Tcf7 祖细胞亚群", "抗 PD-1 响应特征", "空间邻域评分"],
	newNodeKind: "新抽取概念",
	newNodeSummary: (anchor: string) =>
		`由研究者基于 [[${anchor}]] 延伸建立的新科研概念词条，可在右侧补充文献依据或固化为项目记忆。`,
	newNodeRel: "延伸假说",
	linkRel: "机制关联",
	docMemory: (ext: KbFileExt, excerpt: string) => ({
		category: "文献提炼",
		content: `【文献摘录 · ${ext}】${excerpt}`,
	}),
	citeMemory: (ext: KbFileExt, passage: string) => ({
		category: "原文摘录",
		content: `【原文摘录 · ${ext}】${passage}`,
	}),
	nodeMemory: (slug: string, summary: string) => ({
		category: "已确认结论",
		content: `【Wiki 固化 · ${slug}】${summary}`,
	}),
};
