import type { RemoteSkillCatalogItem, SkillCatalogEntry, SkillCatalogSourceInfo } from "../types";

export const SAFE_GITHUB_REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u;

export type RawCatalogItem = Omit<RemoteSkillCatalogItem, "installed" | "installedScope">;

export const PRESET_SKILL_CATALOG_SOURCES: readonly SkillCatalogSourceInfo[] = [
	{
		id: "k-dense-scientific",
		label: "K-Dense Scientific Skills",
		repo: "K-Dense-AI/scientific-agent-skills",
		description: "生物信息、化学、临床与计算生物学开源 agentskills.io 科研技能集（skills/，177 项）。",
		license: "MIT",
		kind: "agentskills",
		homepage: "https://github.com/K-Dense-AI/scientific-agent-skills",
	},
	{
		id: "tooluniverse-skills",
		label: "Harvard ToolUniverse Skills",
		repo: "mims-harvard/ToolUniverse",
		description: "哈佛医学院生信/生物医药主力技能库（567 项，仅索引不预装）。",
		license: "Apache-2.0",
		kind: "claude-marketplace",
		homepage: "https://github.com/mims-harvard/ToolUniverse",
	},
	{
		id: "deepmind-science-skills",
		label: "Google DeepMind Science Skills",
		repo: "google-deepmind/science-skills",
		description: "生命科学数据库技能集（40 项：AlphaFold/AlphaGenome/ChEMBL/ClinVar/Ensembl/bioRxiv）。",
		license: "Apache-2.0",
		kind: "agentskills",
		homepage: "https://github.com/google-deepmind/science-skills",
	},
	{
		id: "anthropic-knowledge-work",
		label: "Anthropic Knowledge Work Skills",
		repo: "anthropics/knowledge-work-plugins",
		description: "Anthropic 科研与知识工作技能集（256 项含 bio-research/，仅取 Skills，跳过托管 MCP）。",
		license: "Apache-2.0",
		kind: "claude-marketplace",
		homepage: "https://github.com/anthropics/knowledge-work-plugins",
	},
	{
		id: "posit-skills",
		label: "Posit R & Quarto Skills",
		repo: "posit-dev/skills",
		description: "Posit 官方 R/ggplot2/Tidyverse/Quarto 统计与出版制图技能集（30 项）。",
		license: "MIT",
		kind: "claude-marketplace",
		homepage: "https://github.com/posit-dev/skills",
	},
	{
		id: "anthropic-life-sciences",
		label: "Anthropic Life Sciences",
		repo: "anthropics/life-sciences",
		description: "生命科学插件市场（只读解析 .claude-plugin/marketplace.json）。",
		license: "上游未声明 LICENSE（安装前请审阅）",
		kind: "claude-marketplace",
		homepage: "https://github.com/anthropics/life-sciences",
	},
	{
		id: "anthropic-skills",
		label: "Anthropic Official Skills",
		repo: "anthropics/skills",
		description: "Anthropic 官方 agentskills.io 参考技能集。",
		license: "Apache-2.0",
		kind: "agentskills",
		homepage: "https://github.com/anthropics/skills",
	},
	{
		id: "openai-skills",
		label: "OpenAI Skills",
		repo: "openai/skills",
		description: "OpenAI 公开 SKILL.md 技能合集。",
		license: "上游未声明 LICENSE（安装前请审阅）",
		kind: "agentskills",
		homepage: "https://github.com/openai/skills",
	},
	{
		id: "pi-packages",
		label: "Pi Packages",
		repo: "pi.dev/packages",
		description: "原生 Pi 扩展与技能包公开索引（只读检索）。",
		license: "公开索引",
		kind: "pi-packages",
		homepage: "https://pi.dev/packages",
	},
	{
		id: "skills-sh",
		label: "skills.sh Global Index",
		repo: "skills.sh",
		description: "Vercel agentskills 全网只读搜索索引（兜底检索，按需审核安装）。",
		license: "MIT（技能按各自上游仓库许可）",
		kind: "skills-sh",
		homepage: "https://skills.sh",
	},
] as const;

export function makeCatalogItem(params: {
	sourceId: string;
	sourceRepo: string;
	slug: string;
	name: string;
	description: string;
	subdirPath: string;
	license: string;
	tags: readonly string[];
	hasScripts: boolean;
	ref?: string;
	commitSha?: string | null;
}): RawCatalogItem {
	const ref = params.ref ?? "main";
	const isGitHub = SAFE_GITHUB_REPO_RE.test(params.sourceRepo);
	const encodedSubdir = params.subdirPath.split("/").map(encodeURIComponent).join("/");
	const homepageUrl = isGitHub
		? `https://github.com/${params.sourceRepo}/tree/${encodeURIComponent(ref)}/${encodedSubdir}`
		: `https://${params.sourceRepo}`;
	const isStandardSkillSubdir =
		params.subdirPath === params.slug || params.subdirPath === `skills/${params.slug}`;
	const pinnedRef = params.commitSha || ref;
	const installSpec = !isGitHub
		? `npm:${params.slug}`
		: isStandardSkillSubdir && ref === "main"
			? `${params.sourceRepo}@${params.slug}`
			: `https://github.com/${params.sourceRepo}/tree/${pinnedRef.split("/").map(encodeURIComponent).join("/")}/${encodedSubdir}`;
	return {
		id: `${params.sourceId}:${params.slug}`,
		slug: params.slug,
		name: params.name,
		description: params.description,
		sourceId: params.sourceId,
		sourceRepo: params.sourceRepo,
		subdirPath: params.subdirPath,
		ref,
		commitSha: params.commitSha ?? null,
		license: params.license,
		tags: params.tags,
		hasScripts: params.hasScripts,
		homepageUrl,
		installSpec,
	};
}

type CuratedSeed = readonly [
	slug: string,
	name: string,
	description: string,
	subdirPath: string,
	tags: readonly string[],
	hasScripts: boolean,
];

const CURATED_SEEDS: Record<string, readonly CuratedSeed[]> = {
	"k-dense-scientific": [
		[
			"bulk-rnaseq",
			"Bulk RNA-seq 分析",
			"差异表达与通路富集分析工作流。",
			"skills/bulk-rnaseq",
			["bioinformatics", "rnaseq"],
			true,
		],
		[
			"single-cell-rna-qc",
			"单细胞 RNA 质控",
			"Scanpy/Seurat 单细胞质控与双细胞过滤。",
			"skills/single-cell-rna-qc",
			["single-cell", "qc"],
			true,
		],
		[
			"rdkit-cheminformatics",
			"RDKit 化学信息学",
			"分子指纹、描述符与类药性筛选。",
			"skills/rdkit-cheminformatics",
			["chemistry", "rdkit"],
			false,
		],
	],
	"anthropic-life-sciences": [
		[
			"clinical-trial-protocol",
			"临床试验方案分析",
			"解析临床试验设计与纳排标准。",
			"plugins/clinical-trial-protocol/skills/clinical-trial-protocol",
			["clinical", "life-sciences"],
			false,
		],
		[
			"protein-structure-review",
			"蛋白结构评审",
			"结合结构生物学注释评估突变位点。",
			"plugins/protein-structure-review/skills/protein-structure-review",
			["protein", "life-sciences"],
			false,
		],
	],
	"anthropic-skills": [
		["pdf", "PDF 文档处理", "提取文本、表格与版面信息。", "skills/pdf", ["official", "documents"], true],
		["docx", "DOCX 文档编辑", "结构化读写 Word 文档。", "skills/docx", ["official", "documents"], true],
	],
	"openai-skills": [
		[
			"skill-creator",
			"Skill 创建器",
			"按 agentskills.io 规范脚手架生成技能。",
			"skills/skill-creator",
			["official", "meta"],
			false,
		],
	],
	"pi-packages": [
		[
			"pi-literature",
			"Pi Literature",
			"科研文献检索、核验与摘要扩展。",
			"packages/pi-literature",
			["pi", "literature"],
			false,
		],
		["pi-studio", "Pi Studio", "科研技能与扩展工作台。", "packages/pi-studio", ["pi", "studio"], false],
	],
	"tooluniverse-skills": [
		[
			"deseq2-differential-expression",
			"DESeq2 差异表达分析",
			"Harvard ToolUniverse 转录组差异表达与富集分析工作流。",
			"skills/deseq2-differential-expression",
			["bioinformatics", "rnaseq", "tooluniverse"],
			false,
		],
		[
			"drug-target-validation",
			"药物靶点验证",
			"靶点通路、临床证据与药物重定位综合分析。",
			"skills/drug-target-validation",
			["drug-discovery", "target", "tooluniverse"],
			false,
		],
	],
	"deepmind-science-skills": [
		[
			"alphafold",
			"AlphaFold 蛋白结构检索",
			"查询 AlphaFold DB 预测结构与置信度评估。",
			"skills/alphafold",
			["protein", "structure", "deepmind"],
			true,
		],
		[
			"clinvar",
			"ClinVar 临床变异检索",
			"查询 ClinVar 基因变异致病性与临床证据。",
			"skills/clinvar",
			["genomics", "variants", "deepmind"],
			true,
		],
	],
	"anthropic-knowledge-work": [
		[
			"scvi-tools",
			"scvi-tools 单细胞建模",
			"bio-research 单细胞深度学习整合与差异分析。",
			"bio-research/skills/scvi-tools",
			["single-cell", "bio-research"],
			false,
		],
		[
			"nextflow-development",
			"Nextflow 流程开发",
			"构建与调试可复现 Nextflow 生信流水线。",
			"bio-research/skills/nextflow-development",
			["nextflow", "workflow", "bio-research"],
			false,
		],
	],
	"posit-skills": [
		[
			"ggplot2",
			"ggplot2 科研制图",
			"Posit 官方 ggplot2 出版级统计可视化与分面排版。",
			"skills/ggplot2",
			["r", "ggplot2", "visualization"],
			false,
		],
		[
			"quarto",
			"Quarto 科研报告",
			"可复现 Quarto 论文、报告与幻灯片排版。",
			"skills/quarto",
			["r", "quarto", "reproducible"],
			false,
		],
	],
};

export function getOfflineCuratedItems(source: SkillCatalogSourceInfo): RawCatalogItem[] {
	const seeds = CURATED_SEEDS[source.id] ?? [];
	return seeds.map(([slug, name, description, subdirPath, tags, hasScripts]) =>
		makeCatalogItem({
			sourceId: source.id,
			sourceRepo: source.repo,
			slug,
			name,
			description,
			subdirPath,
			license: source.license,
			tags,
			hasScripts,
		}),
	);
}

export function parseSkillFrontmatter(raw: string): { name: string; description: string; license?: string } {
	const norm = raw.replace(/^\uFEFF/u, "").replaceAll("\r\n", "\n");
	if (!norm.startsWith("---\n")) return { name: "", description: "" };
	const endIdx = norm.indexOf("\n---", 4);
	if (endIdx < 0) return { name: "", description: "" };
	let name = "";
	let description = "";
	let license = "";
	for (const line of norm.slice(4, endIdx).split("\n")) {
		const idx = line.indexOf(":");
		if (idx <= 0 || /^\s/u.test(line)) continue;
		const key = line.slice(0, idx).trim();
		const val = line
			.slice(idx + 1)
			.trim()
			.replaceAll(/^["']|["']$/gu, "");
		if (key === "name") name = val;
		else if (key === "description") description = val;
		else if (key === "license") license = val;
	}
	return { name, description, ...(license ? { license } : {}) };
}

export function buildInstalledSkillEntry(
	slug: string,
	meta: { name: string; description: string },
	bundle: { sourceRepo?: string; sourceUrl: string; commitSha?: string },
	skillText: string,
	scope: "global" | "project" = "global",
): SkillCatalogEntry {
	return {
		id: slug,
		repo: bundle.sourceRepo ?? bundle.sourceUrl,
		name: meta.name || slug,
		version: bundle.commitSha ?? "",
		summarySource: "original",
		summaryZh: meta.description ? `原文 · ${meta.description}` : slug,
		summaryEn: meta.description || slug,
		detailMarkdown: skillText || meta.description,
		updatable: false,
		source: scope === "project" ? "project" : "user",
		removable: true,
	};
}
