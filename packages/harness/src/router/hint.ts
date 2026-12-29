import {
	DOMAINS,
	type IntentGateCategory,
	type IntentGateMatch,
	isMetaConversation,
	matchIntentGate,
	stripNegatedClauses,
} from "@gyoungwe/drone-contracts";
import { matchCustomDomainAliases } from "../custom-override/runtime.ts";
import type { IndexedEntry } from "./classify.ts";
import { isExplicitFigureRecipeCue, matchFigureRecipeLexical } from "./lexical.ts";
import type { RoutingHint } from "./route-message.ts";

export interface RuleHint {
	domains: string[];
	/** 0.9 for a strong topic or a named skill, 0.5 for broad context words only. */
	confidence: number;
	strength: "strong" | "weak" | "meta";
	category?: "meta-conversation" | IntentGateCategory;
	readonly explicitSkills?: readonly string[];
}

const MAX_HINT_DOMAINS = 2;
const STRONG = 0.9;
const WEAK = 0.5;
/** Bare names shorter than this, or without a separator, are too common to count as naming a skill. */
const MIN_BARE_NAME = 5;

const GLOBAL_STRONG_RE = new Map<string, RegExp>(
	DOMAINS.map((domain) => [
		domain.id,
		new RegExp(
			domain.strong.source,
			domain.strong.flags.includes("g") ? domain.strong.flags : `${domain.strong.flags}g`,
		),
	]),
);

const DOMAIN_ACTION_INTENT: Readonly<Record<string, { readonly re: RegExp; readonly weight: number }>> = {
	"knowledge-base": {
		re: /(?:查|搜|检|看|读|整理|归档|存入|保存|同步|写入|更新).{0,12}(?:知识库|obsidian|vault|zotero|文献库|wiki)|(?:obsidian|vault|知识库).{0,16}(?:笔记|提案|wiki|讲解)/iu,
		weight: 4,
	},
	"writing-review": {
		re: /(?:(?:派|委派|叫|让|请|启动|交给).{0,12}(?:审核|复核|终审|审查|review)(?:\s*bot)?|独立(?:审核|复核|审查|核验)|(?:审核|复核)\s*bot|审稿意见|rebuttal|润色|proofread)/iu,
		weight: 4,
	},
	"data-compute": {
		re: /(?:(?:ssh|远程)\s*(?:连|连接|登录)|提交.{0,20}(?:slurm|集群|作业|hpc)|(?:检查|配置).{0,12}(?:conda|mamba|环境|算力)|在.{0,12}(?:集群|服务器|dell|远程).{0,8}跑)/iu,
		weight: 4,
	},
	"external-apps": {
		re: /(?:操作|操控|控制|打开).{0,12}(?:桌面(?:应用)?|窗口|浏览器|graphpad\s*prism|origin|pymol|igv|excel)|(?:desktop[-_ ]?control|computer[-_ ]?use|agent[-_ ]?desktop)/iu,
		weight: 4,
	},
	"research-planning": {
		re: /(?:立项|规划|制定|起草).{0,12}(?:实验设计|研究设计|研究计划|方案|基金)|多助手协作|科研选题|研究计划书|基金申请/iu,
		weight: 4,
	},
	"literature-web": {
		re: /(?:检索|查找|搜索|搜|找).{0,24}(?:论文|文献|pubmed|arxiv)|精读.{0,12}(?:论文|文献|参考文献)|核对.{0,8}(?:参考文献|引文|引用)/iu,
		weight: 3,
	},
	"figures-presentation": {
		re: /(?:整理成|制作|做|生成|美化|重绘).{0,16}(?:ppt|幻灯片|slides?|海报|poster|配图|正刊图|多面板图)|(?:ppt|幻灯片|slides?).{0,8}(?:美化|排版|制作)/iu,
		weight: 3,
	},
	"single-cell-omics": {
		re: /(?:跑|做|执行|进行).{0,20}(?:差异表达|单细胞|scrna|聚类|deseq|scanpy|转录组|通路富集)|(?:用\s*(?:deseq2?|scanpy)\s*(?:跑|做|分析))/iu,
		weight: 2,
	},
	genomics: {
		re: /(?:建|构建|画|做|跑).{0,12}(?:进化树|系统发育|全基因组共线性|变异检测|基因组组装|基因组注释)|用\s*(?:iq-?tree|raxml)\s*(?:建|做|跑)/iu,
		weight: 2,
	},
	"stats-ml": {
		re: /(?:fdr\s*校正|置换检验|假设检验|统计检验|零假设|功效分析|样本量计算|记到证据账本|写入科研账本|t-test|anova|survival analysis)/iu,
		weight: 2,
	},
	"bio-databases": {
		re: /(?:查|查询|检索|拉取|下载|比对).{0,12}(?:ncbi|kegg|uniprot|ensembl|pdb|reactome|string)/iu,
		weight: 2,
	},
};

function countStrongHits(domainId: string, text: string): number {
	const re = GLOBAL_STRONG_RE.get(domainId);
	if (!re) return 0;
	re.lastIndex = 0;
	let count = 0;
	while (re.exec(text) !== null) {
		count += 1;
		if (re.lastIndex === 0) break;
	}
	return count;
}

function rankStrongDomains(sanitized: string, customDomains: readonly string[]): string[] {
	const customSet = new Set(customDomains);
	const scored: Array<{ id: string; score: number; index: number }> = [];
	for (let index = 0; index < DOMAINS.length; index += 1) {
		const domain = DOMAINS[index];
		if (!domain) continue;
		const hits = countStrongHits(domain.id, sanitized);
		const customBoost = customSet.has(domain.id) ? 2 : 0;
		if (hits === 0 && customBoost === 0) continue;
		const intent = DOMAIN_ACTION_INTENT[domain.id];
		const intentBoost = intent?.re.test(sanitized) ? intent.weight : 0;
		scored.push({ id: domain.id, score: hits + customBoost + intentBoost, index });
	}
	for (const id of customDomains) {
		if (!scored.some((item) => item.id === id)) {
			scored.push({ id, score: 2, index: DOMAINS.length });
		}
	}
	scored.sort((a, b) => b.score - a.score || a.index - b.index);
	return scored.map((item) => item.id);
}

/** D4 rule layer: meta/intent-gate first, negation-stripped ranked strong topic hits next, then broad words; at most two domains. */
export function ruleHint(
	prompt: string,
	domainAliases?: Readonly<Record<string, readonly string[]>>,
): RuleHint | undefined {
	if (isMetaConversation(prompt))
		return { domains: [], confidence: 0.95, strength: "meta", category: "meta-conversation" };
	const gate = matchIntentGate(prompt);
	if (gate && gate.category !== "small_talk")
		return { domains: [], confidence: gate.confidence, strength: "meta", category: gate.category };
	const sanitized = stripNegatedClauses(prompt);
	if (!sanitized) return undefined;
	const recipe = matchFigureRecipeLexical(sanitized);
	const additiveSkills = recipe.matched && recipe.skill ? [recipe.skill] : undefined;
	const custom = domainAliases ? matchCustomDomainAliases(sanitized, domainAliases) : [];
	const combinedStrong = rankStrongDomains(sanitized, custom);
	if (combinedStrong.length) {
		return {
			domains: combinedStrong.slice(0, MAX_HINT_DOMAINS),
			confidence: STRONG,
			strength: "strong",
			...(additiveSkills ? { explicitSkills: additiveSkills } : {}),
		};
	}
	if (recipe.matched) {
		const fallbackDomains = isExplicitFigureRecipeCue(sanitized)
			? [...recipe.domains]
			: ["figures-presentation"];
		return {
			domains: fallbackDomains,
			confidence: STRONG,
			strength: "strong",
			...(additiveSkills ? { explicitSkills: additiveSkills } : {}),
		};
	}
	const weak = DOMAINS.filter((domain) => domain.weak?.test(sanitized)).map((domain) => domain.id);
	return weak.length
		? { domains: weak.slice(0, MAX_HINT_DOMAINS), confidence: WEAK, strength: "weak" }
		: undefined;
}

function escapeRegExp(text: string): string {
	return text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const EXPANDED_SKILL = /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n)?/;

/** Pi expands `/skill:x args` into a `<skill>` block before this hook; split it back into name and user text. */
export function splitPrompt(prompt: string): { invoked?: string; text: string } {
	const match = prompt.match(EXPANDED_SKILL);
	return match ? { invoked: match[1], text: prompt.slice(match[0].length) } : { text: prompt };
}

/**
 * D7: skills the user named this turn — `/skill:x` (raw, or already expanded by Pi) or the skill's name
 * written out. Returns the indexed skill entries, so callers get their domains.
 */
export function namedSkills(prompt: string, entries: readonly IndexedEntry[]): IndexedEntry[] {
	const { invoked, text } = splitPrompt(prompt);
	const explicit = new Set([...text.matchAll(/(?:^|\s)\/skill:([A-Za-z0-9._-]+)/g)].map((match) => match[1]));
	if (invoked) explicit.add(invoked);
	return entries.filter((entry) => {
		if (entry.kind !== "skill") return false;
		if (explicit.has(entry.name)) return true;
		if (entry.name.length < MIN_BARE_NAME || !/[-_]/.test(entry.name)) return false;
		return new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(entry.name)}(?![A-Za-z0-9_-])`, "i").test(text);
	});
}

export const ruleRoute = (rule: RuleHint): RoutingHint => ({
	domains: rule.domains,
	source: rule.strength === "meta" ? "meta" : "rule",
	confidence: rule.confidence,
	...(rule.category ? { category: rule.category } : {}),
	...(rule.explicitSkills?.length ? { explicitSkills: rule.explicitSkills } : {}),
});

export const metaGateHint = (gate: IntentGateMatch): RoutingHint => ({
	domains: [],
	source: "meta",
	confidence: gate.confidence,
	category: gate.category,
	selectedEngine: "rules",
	fallbackUsed: false,
	reason: gate.reason,
});
