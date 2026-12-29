import { type Dirent, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginLocalizedText } from "@gyoungwe/drone-contracts/nsh-protocol";
import { isExecutableScriptPath } from "../nsh-host/handlers/skills-security";
import { EXTRA_SCIENCE_SKILL_LABELS, type RawSkillLabelTuple } from "./science-skill-labels-extra";

export interface ScienceSkillLabelEntry {
	readonly name: PluginLocalizedText;
	readonly summary: PluginLocalizedText;
}

const RAW_SCIENCE_SKILL_LABELS: Readonly<Record<string, RawSkillLabelTuple>> = {
	pubmed_database: [
		"PubMed 生物医学文献库",
		"PubMed Literature",
		"检索 PubMed/PMC 文献、摘要与全文，关联基因与化合物记录。",
		"Search PubMed/PMC abstracts, full text, and linked bio entities.",
	],
	literature_search_europepmc: [
		"Europe PMC 开放文献",
		"Europe PMC Search",
		"检索 Europe PMC 开放获取论文、XML 全文与引文网络。",
		"Search Europe PMC open-access papers, XML full text, and citations.",
	],
	literature_search_openalex: [
		"OpenAlex 学术图谱",
		"OpenAlex Scholarly Graph",
		"查询 OpenAlex 论文、DOI、作者、机构与计量引用指标。",
		"Query OpenAlex works, DOIs, authors, institutions, and citation metrics.",
	],
	literature_search_arxiv: [
		"arXiv 预印本检索",
		"arXiv Preprints",
		"按主题或编号检索 arXiv 预印本元数据、摘要与全文。",
		"Search arXiv preprints by topic or ID and fetch abstracts or full text.",
	],
	literature_search_biorxiv: [
		"bioRxiv / medRxiv 预印本",
		"bioRxiv & medRxiv",
		"按学科与时间窗口浏览生命科学及医学预印本与正式版关系。",
		"Browse bioRxiv/medRxiv preprints by category, date window, and DOI.",
	],
	alphagenome_atlas_website_links: [
		"AlphaGenome 图谱深链",
		"AlphaGenome Atlas Links",
		"生成单变异与基因座的 AlphaGenome Atlas 网页可视化链接。",
		"Construct deep links to AlphaGenome Atlas variant and locus views.",
	],
	alphagenome_single_variant_analysis: [
		"AlphaGenome 单变异分析",
		"AlphaGenome Single Variant",
		"围绕单个基因组变异执行参考/突变等位基因功能预测分析。",
		"Run reference-vs-alternate functional predictions for a single variant.",
	],
	alphagenome_variant_impact_score: [
		"AlphaGenome 变异影响评分",
		"AlphaGenome AVI Scoring",
		"查询 AVI 变异功能影响评分、批量注释与饱和突变扫描。",
		"Query AlphaGenome Variant Impact scores and saturation window scans.",
	],
	clinvar_database: [
		"ClinVar 临床致病性",
		"ClinVar Pathogenicity",
		"查询人类变异临床意义分类、审核等级与致病证据依据。",
		"Query ClinVar clinical significance, review status, and evidence.",
	],
	dbsnp_database: [
		"dbSNP 变异标识映射",
		"dbSNP Variant Mapping",
		"在 rsID、GRCh38 VCF 坐标与 HGVS 命名之间精准互转。",
		"Resolve rsIDs, GRCh38 VCF coordinates, and HGVS nomenclature.",
	],
	ensembl_database: [
		"Ensembl 基因与 VEP 注释",
		"Ensembl & VEP",
		"解析基因/转录本/蛋白 ID，获取外显子结构与 VEP 变异后果。",
		"Resolve gene/transcript/protein IDs, exon structures, and VEP effects.",
	],
	gnomad_database: [
		"gnomAD 人群频率与约束",
		"gnomAD Allele Frequency",
		"查询人群等位基因频率与基因功能缺失约束指标（pLI/LOEUF）。",
		"Query population allele frequencies and gene constraint (pLI/LOEUF).",
	],
	gtex_database: [
		"GTEx 组织表达与 eQTL",
		"GTEx Expression & eQTL",
		"获取 54 种正常人体组织的定量 RNA 表达与变异 eQTL 数据。",
		"Retrieve quantitative RNA expression and eQTLs across 54 human tissues.",
	],
	encode_ccres_database: [
		"ENCODE 顺式调控元件",
		"ENCODE cCREs",
		"查询人类细胞系顺式调控元件（cCRE）注释与 ChIP-seq 实验。",
		"Query ENCODE cis-regulatory element annotations and ChIP-seq tracks.",
	],
	jaspar_database: [
		"JASPAR 转录因子基序",
		"JASPAR TF Motifs",
		"获取转录因子结合位点频率矩阵（PFM/PWM）与基序元数据。",
		"Retrieve transcription factor PFM/PWM binding profiles from JASPAR.",
	],
	ucsc_conservation_and_tfbs: [
		"UCSC 进化保守性与 TFBS",
		"UCSC Conservation & TFBS",
		"获取 phyloP/phastCons 保守性分值与转录因子结合位点。",
		"Fetch phyloP/phastCons conservation scores and TFBS tracks from UCSC.",
	],
	unibind_database: [
		"UniBind 实验验证结合位点",
		"UniBind TFBS",
		"检索实验验证的直接 TF-DNA 结合位点与 BED/FASTA 数据集。",
		"Query experimentally validated direct TF-DNA binding sites in UniBind.",
	],
	human_protein_atlas_database: [
		"Human Protein Atlas 蛋白图谱",
		"Human Protein Atlas",
		"查询人类蛋白在组织、单细胞与亚细胞定位中的表达分布。",
		"Query human protein tissue, single-cell, and subcellular localization.",
	],
	alphafold_database_fetch_and_analyze: [
		"AlphaFold 预测结构分析",
		"AlphaFold DB Fetch",
		"获取 AlphaFold DB 蛋白结构模型、pLDDT 与 PAE 置信度指标。",
		"Fetch AlphaFold DB structures and inspect pLDDT/PAE confidence metrics.",
	],
	pdb_database: [
		"RCSB PDB 实验结构库",
		"RCSB PDB Structures",
		"检索实验解析的生物大分子三维结构、分辨率与配体信息。",
		"Search experimentally determined 3D structures, resolution, and ligands.",
	],
	uniprot_database: [
		"UniProt 蛋白序列与功能",
		"UniProt Knowledgebase",
		"查询蛋白序列、功能域、翻译后修饰与跨库交叉引用。",
		"Query protein sequences, functional domains, PTMs, and cross-refs.",
	],
	interpro_database: [
		"InterPro 蛋白家族与结构域",
		"InterPro Domains",
		"注释蛋白家族、保守结构域与功能位点签名。",
		"Annotate protein families, conserved domains, and functional sites.",
	],
	foldseek_structural_search: [
		"Foldseek 三维结构检索",
		"Foldseek Structural Search",
		"基于三维蛋白结构快速搜索远缘同源结构与折叠相似性。",
		"Search remote structural homologs and fold similarity via Foldseek.",
	],
	pymol: [
		"PyMOL 分子结构可视化",
		"PyMOL Visualization",
		"生成可复现的 PyMOL 结构对齐、位点高亮与出版级渲染脚本。",
		"Generate reproducible PyMOL alignment, highlight, and figure scripts.",
	],
	chembl_database: [
		"ChEMBL 药物活性数据库",
		"ChEMBL Bioactivity",
		"查询小分子化合物活性测定（IC50/Ki）、靶点与药物临床阶段。",
		"Query small-molecule bioactivities, targets, and clinical phases.",
	],
	pubchem_database: [
		"PubChem 化合物理化性质",
		"PubChem Compounds",
		"检索化合物 CID、SMILES、InChIKey、盐型与理化性质。",
		"Look up compound CIDs, SMILES, InChIKey, salt forms, and properties.",
	],
	string_database: [
		"STRING 蛋白互作网络",
		"STRING PPI Network",
		"构建蛋白-蛋白相互作用网络并分析功能富集通路。",
		"Build protein-protein interaction networks and enrichment analyses.",
	],
	clinical_trials_database: [
		"ClinicalTrials.gov 临床试验",
		"ClinicalTrials.gov",
		"按适应症、药物、分期或 NCT 编号检索临床试验设计与终点。",
		"Search trials by condition, drug, phase, or NCT ID via APIv2.",
	],
	openfda_database: [
		"openFDA 药品监管与安全",
		"openFDA Regulatory",
		"检索 FDA 不良事件报告、药品标签、召回与器械审批记录。",
		"Query FDA adverse events, drug labels, recalls, and device clearances.",
	],
	opentargets_database: [
		"Open Targets 靶点疾病关联",
		"Open Targets Platform",
		"评估靶点-疾病遗传/组学证据、成药性与已知药物管线。",
		"Evaluate target-disease genetic evidence, tractability, and known drugs.",
	],
	reactome_database: [
		"Reactome 生物信号通路",
		"Reactome Pathways",
		"查询分子信号通路、反应步骤与基因集通路富集关系。",
		"Query curated molecular pathways, reactions, and gene enrichment.",
	],
	ncbi_sequence_fetch: [
		"NCBI 核酸与蛋白序列获取",
		"NCBI Sequence Fetch",
		"按登录号批量下载 RefSeq/GenBank 核酸与蛋白 FASTA 序列。",
		"Fetch RefSeq/GenBank nucleotide and protein FASTA records by accession.",
	],
	protein_sequence_msa: [
		"蛋白多序列比对（MSA）",
		"Protein Sequence MSA",
		"执行蛋白多序列比对并评估位点保守性与序列一致性。",
		"Run protein multiple sequence alignments and conservation scoring.",
	],
	protein_sequence_similarity_search: [
		"蛋白序列相似性检索",
		"Protein Similarity Search",
		"执行同源蛋白序列比对与显著性（E-value）同源发现。",
		"Run protein homology similarity searches and E-value filtering.",
	],
	embl_ebi_ols: [
		"EMBL-EBI 生物本体查询（OLS）",
		"EMBL-EBI OLS Ontologies",
		"检索 GO、DOID、HP 等 250+ 生物医学本体术语与层级关系。",
		"Search 250+ biomedical ontologies (GO, DOID, HP) and term hierarchies.",
	],
	quickgo_database: [
		"QuickGO 基因本体注释",
		"QuickGO Annotations",
		"查询基因 GO 功能注释、证据代码（ECO）与本体祖先关系。",
		"Query Gene Ontology annotations, ECO evidence codes, and hierarchies.",
	],
	uv: [
		"uv Python 环境管理",
		"uv Python Runtime",
		"检查与配置 uv 运行时以隔离运行科研 Python 技能脚本。",
		"Ensure uv Python runtime availability for isolated scientific scripts.",
	],
};

export function getScienceSkillLabel(skillId: string): ScienceSkillLabelEntry | undefined {
	const t = EXTRA_SCIENCE_SKILL_LABELS[skillId] ?? RAW_SCIENCE_SKILL_LABELS[skillId];
	return t ? { name: [t[0], t[1]], summary: [t[2], t[3]] } : undefined;
}

const MAX_FRONTMATTER_BYTES = 16 * 1024;
const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_FILES = 200;

function truncateSummary(raw: string, maxLen = 160): string {
	const single = raw.replaceAll(/\s+/gu, " ").trim();
	return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single;
}

function parseSkillFrontmatter(text: string): { name?: string; description?: string } {
	const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text);
	if (!match?.[1]) return {};
	let name: string | undefined;
	let description: string | undefined;
	for (const line of match[1].split(/\r?\n/u)) {
		const m = /^(name|description)\s*:\s*(.+)$/iu.exec(line.trim());
		if (!m?.[1] || !m[2]) continue;
		const val = m[2]
			.trim()
			.replaceAll(/^["']|["']$/gu, "")
			.trim();
		if (!val) continue;
		if (m[1].toLowerCase() === "name" && !name) name = val.slice(0, 120);
		if (m[1].toLowerCase() === "description" && !description) description = truncateSummary(val, 160);
	}
	return { ...(name ? { name } : {}), ...(description ? { description } : {}) };
}

function scanHasScripts(dir: string, depth: number, counter: { count: number }): boolean {
	if (depth > MAX_SCAN_DEPTH || counter.count >= MAX_SCAN_FILES) return false;
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return false;
	}
	for (const entry of entries) {
		counter.count += 1;
		if (counter.count > MAX_SCAN_FILES) return false;
		if (entry.isSymbolicLink()) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (scanHasScripts(full, depth + 1, counter)) return true;
		} else if (entry.isFile() && isExecutableScriptPath(entry.name)) {
			return true;
		}
	}
	return false;
}

/**
 * Bounded read of a skill directory to extract YAML frontmatter (`name`/`description` <= 160 chars)
 * and compute real `hasScripts` via `isExecutableScriptPath`.
 */
export function readSkillMetadataFromDir(skillDir: string): {
	readonly name?: string;
	readonly description?: string;
	readonly hasScripts: boolean;
} {
	const st = lstatSync(skillDir, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isDirectory()) return { hasScripts: false };
	let frontmatter: { name?: string; description?: string } = {};
	const mdPath = join(skillDir, "SKILL.md");
	const mdStat = lstatSync(mdPath, { throwIfNoEntry: false });
	if (mdStat && !mdStat.isSymbolicLink() && mdStat.isFile()) {
		try {
			const buf = readFileSync(mdPath);
			frontmatter = parseSkillFrontmatter(
				buf.subarray(0, Math.min(buf.length, MAX_FRONTMATTER_BYTES)).toString("utf8"),
			);
		} catch {
			// Best-effort metadata read
		}
	}
	return { ...frontmatter, hasScripts: scanHasScripts(skillDir, 0, { count: 0 }) };
}
