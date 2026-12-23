/**
 * Shared deterministic skill-to-builtin-specialist-bot auto-mapping (T913).
 *
 * Keeps frontend UI indicators and backend runtime roster resolution strictly aligned
 * without duplicating classification tables across packages.
 */

export const BUILTIN_SPECIALIST_BOT_IDS = ["analysis", "literature", "knowledge", "review"] as const;
export type BuiltinSpecialistBotId = (typeof BUILTIN_SPECIALIST_BOT_IDS)[number];

export interface SkillAutoMapInput {
	readonly name: string;
	readonly description?: string;
	readonly domain?: string;
	readonly repository?: string;
	readonly path?: string;
}

const MAIN_PLAYBOOK_PATTERN = /^main-/iu;

/**
 * Core general bioinformatics, statistics, compute, plotting, and bio-database domains
 * eligible for automatic preload on the `analysis` specialist bot.
 * Specialized vertical domains (wet-lab, imaging, materials/geo, drug/chem) stay on-demand
 * via router keyword matching or `skill_search`.
 */
const ANALYSIS_DOMAINS = new Set<string>([
	"single-cell-omics",
	"genomics",
	"stats-ml",
	"data-compute",
	"figures-presentation",
	"bio-databases",
]);

/** Domains explicitly excluded from unconditional `analysis` preload (even on text hits). */
const ANALYSIS_ON_DEMAND_DOMAINS = new Set<string>([
	"lab-engineering",
	"imaging-medical",
	"physics-geo-materials",
	"chem-protein-drug",
]);

/**
 * Highly specialized wet-lab, cloud-lab, lab-hardware, and flow-cytometry skills kept on-demand
 * regardless of domain, repo (`bioskills`), or description keywords.
 */
export const ANALYSIS_ON_DEMAND_SKILLS = new Set<string>([
	"flowkit",
	"flowio",
	"adaptyv",
	"benchling-integration",
	"ginkgo-cloud-lab",
	"lab-hardware-cad",
	"labarchive-integration",
	"omero-integration",
	"opentrons-integration",
	"protocolsio-integration",
	"pylabrobot",
]);

const LITERATURE_DOMAINS = new Set<string>(["literature-web"]);
const KNOWLEDGE_DOMAINS = new Set<string>(["knowledge-base"]);

const ANALYSIS_REPO_PATTERN = /\b(?:bioskills|gptomics\/bioskills|openai-bio)\b/iu;

const ANALYSIS_TEXT_PATTERN =
	/\b(?:bioinformatics|omics|single[-_ ]?cell|scrna|rna[-_ ]?seq|deseq2?|scanpy|scvelo|scvi|genom(?:e|ics)?|phylogen\w*|proteom\w*|metabolom\w*|epigenom\w*|chip[-_ ]?seq|atac[-_ ]?seq|metagenom\w*|microbiome|variant[-_ ]?call\w*|vcf|bam|blast|crispr|docking|alphafold|rdkit|gromacs|biopython|bioskills|differential[-_ ]?expression|pathway[-_ ]?enrichment|gsea|anova|regression|survival[-_ ]?analysis|machine[-_ ]?learning|deep[-_ ]?learning|pytorch|sklearn|nextflow|snakemake|slurm|hpc|data[-_ ]?(?:analysis|clean\w*|science)|volcano[-_ ]?plot|heatmap|matplotlib|ggplot2?|seaborn|uniprot|ensembl|ncbi|kegg|reactome|nature[-_ ]?figure|figure[-_ ]?curator)\b|生信|组学|单细胞|转录组|基因组|差异表达|通路富集|富集分析|统计分析|机器学习|科研绘图|数值计算|实验分析|可视化/iu;

const LITERATURE_TEXT_PATTERN =
	/\b(?:literature|citation|bibliograph\w*|pubmed|arxiv|biorxiv|medrxiv|semantic[-_ ]?scholar|crossref|openalex|zotero|paper[-_ ]?(?:search|read\w*|xray|trans\w*|writing|polish\w*)|manuscript|systematic[-_ ]?review|meta[-_ ]?analysis|review[-_ ]?writing|academic[-_ ]?(?:writing|translat\w*)|proofread\w*|polish\w*|rebuttal|response[-_ ]?to[-_ ]?reviewers|nature[-_ ]?(?:writing|polishing|reader|response|paper2\w*))\b|文献|论文检索|文献综述|引文|参考文献|论文写作|论文润色|学术翻译|写作润色/iu;

const KNOWLEDGE_TEXT_PATTERN =
	/\b(?:knowledge[-_ ]?(?:base|graph|vault|search|wiki|explainer)|vault|obsidian|logseq|wiki|zettelkasten|second[-_ ]?brain|note[-_ ]?(?:taking|org\w*|manage\w*)|experiment[-_ ]?log|memory[-_ ]?(?:curat\w*|org\w*))\b|知识库|知识图谱|笔记整理|双链笔记/iu;

const REVIEW_TEXT_PATTERN =
	/\b(?:peer[-_ ]?review|reviewer|nature[-_ ]?(?:reviewer|ref[-_ ]?verifier|statistics|data)|ref[-_ ]?verifier|quality[-_ ]?(?:control|check)|qc|audit|verif(?:y|ier|ication)|reproducib\w*|fact[-_ ]?check|stat(?:s|istical)[-_ ]?(?:audit|review|check|report\w*)|code[-_ ]?review|result[-_ ]?review|evidence[-_ ]?(?:validate|verify|flywheel))\b|审稿|核验|审核|质控|复现检查|统计审查|代码审查|交付审查/iu;

export function isBuiltinSpecialistBotId(id: string): id is BuiltinSpecialistBotId {
	return (BUILTIN_SPECIALIST_BOT_IDS as readonly string[]).includes(id);
}

/**
 * Determine which built-in specialist bots (`analysis`, `literature`, `knowledge`, `review`)
 * should automatically receive a skill by default.
 *
 * Generic or unclassifiable skills return `[]` so they remain available on `main`
 * without polluting every specialist bot.
 */
export function matchAutoSpecialistBots(skill: SkillAutoMapInput): BuiltinSpecialistBotId[] {
	const name = skill.name.trim();
	if (!name || MAIN_PLAYBOOK_PATTERN.test(name)) return [];

	const matched = new Set<BuiltinSpecialistBotId>();
	const domain = skill.domain?.trim().toLowerCase() ?? "";
	const repo = `${skill.repository ?? ""} ${skill.path ?? ""}`.trim();
	const text = `${name} ${skill.description ?? ""}`.trim();
	const skipAnalysis =
		ANALYSIS_ON_DEMAND_SKILLS.has(name.toLowerCase()) ||
		(domain !== "" && ANALYSIS_ON_DEMAND_DOMAINS.has(domain));

	if (domain) {
		if (ANALYSIS_DOMAINS.has(domain)) return skipAnalysis ? [] : ["analysis"];
		if (LITERATURE_DOMAINS.has(domain)) return ["literature"];
		if (KNOWLEDGE_DOMAINS.has(domain)) return ["knowledge"];
		if (domain === "writing-review") {
			const isReview = REVIEW_TEXT_PATTERN.test(text);
			const isLit = LITERATURE_TEXT_PATTERN.test(text);
			if (isReview) matched.add("review");
			if (isLit || !isReview) matched.add("literature");
			return BUILTIN_SPECIALIST_BOT_IDS.filter((id) => matched.has(id));
		}
	}

	if (!skipAnalysis && ANALYSIS_TEXT_PATTERN.test(text)) matched.add("analysis");
	if (LITERATURE_TEXT_PATTERN.test(text)) matched.add("literature");
	if (KNOWLEDGE_TEXT_PATTERN.test(text)) matched.add("knowledge");
	if (REVIEW_TEXT_PATTERN.test(text)) matched.add("review");

	if (!skipAnalysis && matched.size === 0 && ANALYSIS_REPO_PATTERN.test(repo)) {
		matched.add("analysis");
	}

	return BUILTIN_SPECIALIST_BOT_IDS.filter((id) => matched.has(id));
}

/**
 * Group installed skills into each built-in specialist bot's auto-matched skill list.
 */
export function computeAutoMatchedSkillsByBot(
	skills: readonly SkillAutoMapInput[],
): Record<BuiltinSpecialistBotId, string[]> {
	const buckets: Record<BuiltinSpecialistBotId, Set<string>> = {
		analysis: new Set(),
		literature: new Set(),
		knowledge: new Set(),
		review: new Set(),
	};
	for (const skill of skills) {
		const name = skill.name.trim();
		if (!name) continue;
		for (const botId of matchAutoSpecialistBots(skill)) {
			buckets[botId].add(name);
		}
	}
	return {
		analysis: [...buckets.analysis],
		literature: [...buckets.literature],
		knowledge: [...buckets.knowledge],
		review: [...buckets.review],
	};
}
