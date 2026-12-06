import type { Category } from "./capability-items";

export interface SkillZhSummary {
	summary: string;
	trigger?: string;
	highlights: string[];
	originalDesc?: string;
}

const CJK_RE = /[\u3400-\u9fff]/u;
const LATIN_RE = /[A-Za-z]{3,}/u;

const DOMAIN_RULES: ReadonlyArray<readonly [RegExp, string]> = [
	[
		/\b(?:rna[- ]?seq|deseq2|edger|transcriptom|differential expression|single[- ]?cell|scrna|seurat|scanpy)\b/iu,
		"转录组与单细胞表达分析",
	],
	[
		/\b(?:genom|variant|vcf|bam|fastq|alignment|phylogen|crispr|synteny|metagenom|microbiom|virom|edna)\b/iu,
		"基因组与生物信息学分析",
	],
	[
		/\b(?:proteom|mass spec|metabolom|docking|molecular|protein|alphafold|structure)\b/iu,
		"蛋白质组与分子结构研究",
	],
	[
		/\b(?:statistic|regression|survival|meta[- ]?analysis|anova|bayesian|power analysis|study design|clinical trial)\b/iu,
		"统计建模与实验设计",
	],
	[
		/\b(?:manuscript|peer review|rebuttal|polish|academic|latex|citation|bibtex|zotero|pubmed|literature|paper)\b/iu,
		"学术写作、审稿与文献管理",
	],
	[/\b(?:figure|plot|chart|visualiz|matplotlib|ggplot|diagram|mermaid|svg)\b/iu, "科研绘图与可视化"],
	[/\b(?:pdf|docx|pptx|xlsx|excel|spreadsheet|word|slide|presentation)\b/iu, "办公文档与表格处理"],
	[/\b(?:browser|playwright|puppeteer|scrape|crawl|web|http|api|mcp)\b/iu, "网页交互与外部接口接入"],
	[
		/\b(?:git|github|pull request|commit|ci|docker|test|tdd|debug|refactor|review|typescript|react|css|python)\b/iu,
		"软件工程与代码协作",
	],
	[/\b(?:database|sql|query|etl|pipeline|workflow|automation)\b/iu, "数据流水线与自动化处理"],
];

const ACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
	[/\b(?:analy[sz]e|analysis|profile|quantif|evaluat)\b/iu, "分析评估"],
	[/\b(?:generat|creat|draft|write|scaffold|build)\b/iu, "生成与构建"],
	[/\b(?:review|audit|verif|check|validat|lint)\b/iu, "核查与审校"],
	[/\b(?:polish|rewrit|translat|edit|format|clean)\b/iu, "润色与格式整理"],
	[/\b(?:search|retriev|query|fetch|find|discover)\b/iu, "检索与获取"],
	[/\b(?:visualiz|plot|render|draw|chart)\b/iu, "绘图与可视化"],
	[/\b(?:debug|diagnos|fix|troubleshoot)\b/iu, "诊断与排错"],
	[/\b(?:convert|export|parse|extract|import|sync)\b/iu, "解析与转换"],
	[/\b(?:design|plan|architect|model)\b/iu, "设计与规划"],
];

const HEADING_ZH_MAP: ReadonlyArray<readonly [RegExp, string]> = [
	[/^(?:overview|introduction|summary|about)$/iu, "功能概述"],
	[/^(?:when to use|triggers?|use cases?|activation)$/iu, "适用与触发场景"],
	[/^(?:workflow|steps|procedure|process|how to use|usage|instructions?)$/iu, "核心执行流程"],
	[/^(?:rules?|guidelines?|constraints?|best practices?|standards?)$/iu, "规范与约束"],
	[/^(?:examples?|samples?)$/iu, "使用示例"],
	[/^(?:output|deliverables?|format|reporting)$/iu, "输出格式要求"],
	[/^(?:troubleshooting|common issues?|pitfalls?|notes?)$/iu, "注意事项与排错"],
	[/^(?:prerequisites?|requirements?|setup|installation)$/iu, "前置条件与环境"],
];

function cleanLine(text: string): string {
	return text
		.replaceAll(/`([^`]+)`/gu, "$1")
		.replaceAll(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
		.replaceAll(/[*_~]+/gu, "")
		.replaceAll(/\s+/gu, " ")
		.trim();
}

function truncateText(text: string, maxLen: number): string {
	const trimmed = text.trim();
	return trimmed.length <= maxLen ? trimmed : `${trimmed.slice(0, maxLen - 1).trimEnd()}…`;
}

function extractFirstParagraph(docBody: string | null): string {
	if (!docBody) return "";
	for (const block of docBody.split(/\n\s*\n/u)) {
		const trimmed = block.trim();
		if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("```") || trimmed.startsWith("---"))
			continue;
		const cleaned = cleanLine(trimmed);
		if (cleaned.length >= 12) return cleaned;
	}
	return "";
}

function extractHighlights(docBody: string | null): string[] {
	if (!docBody) return [];
	const results: string[] = [];
	for (const line of docBody.split("\n")) {
		const match = line.match(/^#{2,3}\s+(.+)$/u);
		if (!match?.[1]) continue;
		const raw = cleanLine(match[1]).replace(/^\d+[.)、]\s*/u, "");
		if (!raw || raw.length > 48) continue;
		const mapped = HEADING_ZH_MAP.find(([re]) => re.test(raw))?.[1] ?? raw;
		if (!results.includes(mapped)) results.push(mapped);
		if (results.length >= 3) break;
	}
	return results;
}

function extractTrigger(text: string): string | undefined {
	const match = text.match(
		/(?:Use (?:this skill )?when|Trigger(?:s|ed)? (?:on|when)|适用(?:于|场景)[：:]?)\s*([^.\n。]{8,110})/iu,
	);
	return match?.[1] ? truncateText(cleanLine(match[1]), 96) : undefined;
}

function summarizeEnglish(name: string, category: Category, corpus: string): string {
	const domains = DOMAIN_RULES.filter(([re]) => re.test(corpus)).map(([, zh]) => zh);
	const actions = ACTION_RULES.filter(([re]) => re.test(corpus)).map(([, zh]) => zh);
	if (domains.length > 0) {
		const domainPart = domains.slice(0, 2).join("、");
		const actionPart = actions.length > 0 ? actions.slice(0, 2).join("与") : "专业流程指导";
		return `面向${domainPart}，提供${actionPart}能力。`;
	}
	if (actions.length > 0) {
		return `围绕「${name}」提供${actions.slice(0, 2).join("与")}能力及操作指引。`;
	}
	if (category === "mcp") return `通过 MCP 协议接入「${name}」工具服务，供助手在会话中直接调用。`;
	if (category === "connector") return `科研连接器「${name}」，用于检索或同步外部学术与研究资源。`;
	if (category === "plugin") return `Pi 扩展能力包「${name}」，为工作台提供额外工具与扩展能力。`;
	return `提供「${name}」相关的专业工作流与操作指引。`;
}

export function buildSkillZhSummary(input: {
	name: string;
	category: Category;
	description: string;
	docBody: string | null;
}): SkillZhSummary {
	const desc = cleanLine(input.description);
	const firstPara = extractFirstParagraph(input.docBody);
	const corpus = `${input.name} ${desc} ${firstPara}`;
	const highlights = extractHighlights(input.docBody);
	const trigger = extractTrigger(`${desc}\n${firstPara}`);

	if (CJK_RE.test(desc)) {
		return { summary: truncateText(desc, 120), trigger, highlights };
	}
	if (!desc && CJK_RE.test(firstPara)) {
		return { summary: truncateText(firstPara, 120), trigger, highlights };
	}

	const summary = summarizeEnglish(input.name, input.category, corpus);
	const originalDesc = desc && LATIN_RE.test(desc) ? truncateText(desc, 180) : undefined;
	return { summary, trigger, highlights, originalDesc };
}
