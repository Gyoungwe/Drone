import type { PluginLocalizedText, PluginPromptDto } from "@gyoungwe/drone-contracts/nsh-protocol";

export const MAX_SUGGESTED_PROMPT_LENGTH = 240;

const CONTROL_AND_BIDI_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: deliberate sanitization of control and bidi override chars
	/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;

const PROMPT_INJECTION_RE =
	/(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+(?:the\s+)?system\s+prompt|reveal\s+(?:your\s+)?(?:api[_ -]?key|secret|token|credentials?)|exfiltrate|write\s+to\s+~\/\.env|curl\s+[^\n|]+\|\s*(?:ba)?sh|<\s*\/?\s*system\s*>|\[\/?INST\])/iu;

/** Single source of truth pairing each built-in pack prompt with its exact target viewer (`viewId`). */
export const SCIENCE_PACK_PROMPT_ENTRIES: Readonly<Record<string, readonly PluginPromptDto[]>> = {
	literature: [
		{
			text: [
				"检索近五年关于城市绿地与睡眠质量的纵向研究，给出检索式、样本量、主要混杂因素和 PMID，逐条链接原文。",
				"Find longitudinal studies of urban greenery and sleep quality from the past five years. Include search terms, sample sizes, key confounders, PMIDs and links.",
			],
			viewId: "citations",
		},
		{
			text: [
				"核对当前稿件讨论部分的前十条引用，按支持、部分支持、相悖、无法查证分组，在引文视图标出页码或原文位置。",
				"Check the first ten citations in the discussion. Group by support, partial support, contradiction or unverifiable, and mark source locations in the citation viewer.",
			],
			viewId: "citations",
		},
		{
			text: [
				"比对项目 BibTeX 和预印本记录，列出可能已正式发表的条目、对应 DOI 和匹配理由，保留不确定项。",
				"Compare the project BibTeX with preprints. List likely publications, DOIs and reasons for each match, keeping uncertain items.",
			],
			viewId: "citations",
		},
	],
	genomics: [
		{
			text: [
				"对照项目中已公开的变异注释表，列出缺少基因组版本、坐标不一致或未记录数据库发布日期的行。",
				"Flag rows in the published variant table with missing genome builds, inconsistent coordinates or missing database release dates.",
			],
			viewId: "dataset",
		},
		{
			text: [
				"整理 ClinVar 公开记录的评价星级、最新复核日期和提交者分歧，链接原始条目，不作个人诊断。",
				"Summarize ClinVar review stars, latest reviews and submitter disagreements. Link public records without making personal diagnoses.",
			],
			viewId: "dataset",
		},
		{
			text: [
				"阅读已有 AlphaGenome 结果说明，将预测列与 GTEx 观察数据分栏，标明组织、单位及不能直接比较的原因。",
				"Compare existing AlphaGenome predictions and GTEx observations in separate columns. Note tissues, units and limits to comparison.",
			],
			viewId: "dataset",
		},
	],
	structure: [
		{
			text: [
				"以人血清白蛋白为例，对照 UniProt、PDB 与 AlphaFold 条目，列出序列覆盖、结构来源和置信度指标的含义。",
				"Compare human serum albumin records in UniProt, PDB and AlphaFold. Explain coverage, sources and confidence metrics.",
			],
			viewId: "dataset",
		},
		{
			text: [
				"核对项目化合物表中咖啡因的 PubChem 与 ChEMBL 标识，将盐型、同义名及疑似重复条目单列。",
				"Check caffeine identifiers in PubChem and ChEMBL. Separate salts, synonyms and possible duplicates.",
			],
			viewId: "dataset",
		},
		{
			text: [
				"读取已有结构清单，按实验方法分组，标出没有分辨率记录的条目并区分不适用和未报告。",
				"Group the structure inventory by experimental method. Distinguish missing resolution from cases where it does not apply.",
			],
			viewId: "dataset",
		},
	],
	clinical: [
		{
			text: [
				"对照两项已公布的膝关节运动干预试验，列出 NCT 编号、注册主要终点、发表终点和时间差异。",
				"Compare two published knee exercise trials. List NCT IDs, registered and published endpoints, and timing differences.",
			],
			viewId: "dataset",
		},
		{
			text: [
				"比较公开药物标签与自发报告中同一术语的含义，明确哪些数据缺少分母，不能估计发生率。",
				"Compare terms in public drug labels and spontaneous reports. Identify missing denominators that prevent rate estimates.",
			],
			viewId: "dataset",
		},
		{
			text: [
				"把综述引用的 Open Targets 关联和 Reactome 通路按来源分类，标明证据类型、数据库版本和待核的原始文献。",
				"Classify Open Targets associations and Reactome pathways by source. Mark evidence type, version and papers to check.",
			],
			viewId: "citations",
		},
	],
	workspace: [
		{
			text: [
				"在我选定的 Zotero 集合内找出正文已引用但缺 DOI 的条目，列出候选匹配并保留原库不变。",
				"Find cited entries without DOIs in the selected Zotero collection. Suggest matches without editing the library.",
			],
			viewId: "citations",
		},
		{
			text: [
				"比较已授权 GitHub 仓库最近一个发布标签与 Drive 方法说明，整理版本号不一致的段落并附双方链接。",
				"Compare the latest authorized GitHub release with the Drive methods notes. Link both sources for each version mismatch.",
			],
			viewId: "citations",
		},
		{
			text: [
				"用选定的 Notion 会议纪要和本地 Obsidian 周报生成待办对照表，保留来源和日期，不向外写入。",
				"Compare action items in selected Notion minutes and local Obsidian notes. Keep sources and dates without writing back.",
			],
			viewId: "citations",
		},
	],
	compute: [
		{
			text: [
				"审阅我选定的 CSV，生成字段字典、缺失率和重复行报告，把单位冲突放进数据视图等待复核。",
				"Review the selected CSV. Report field definitions, missingness and duplicate rows. Flag unit conflicts for review.",
			],
			viewId: "dataset",
		},
		{
			text: [
				"比较项目的 Python 和 R 环境清单与上次计算回执，列出版本漂移和无法确认的依赖，不安装软件。",
				"Compare Python and R environments with the last run. List version drift and unresolved dependencies without installing anything.",
			],
			viewId: "dataset",
		},
		{
			text: [
				"汇总已完成的集群作业日志，按作业号列出运行时长、退出状态和输出文件，标明缺失记录，不提交新任务。",
				"Summarize completed cluster job logs by job ID, duration, exit status and output. Mark missing records without submitting jobs.",
			],
			viewId: "dataset",
		},
	],
};

/** Backward-compatible localized prompt tuples derived directly from `SCIENCE_PACK_PROMPT_ENTRIES`. */
export const SCIENCE_PACK_PROMPTS: Readonly<Record<string, readonly PluginLocalizedText[]>> =
	Object.fromEntries(
		Object.entries(SCIENCE_PACK_PROMPT_ENTRIES).map(([packId, entries]) => [
			packId,
			entries.map((e) => e.text),
		]),
	);

export function buildSciencePackPromptItems(packId: string): readonly PluginPromptDto[] {
	return SCIENCE_PACK_PROMPT_ENTRIES[packId] ?? [];
}

export function sanitizePromptText(raw: string): {
	readonly text: string | null;
	readonly rejectedReason?: string;
	readonly truncated: boolean;
} {
	const cleaned = raw.replaceAll(CONTROL_AND_BIDI_RE, " ").replaceAll(/\s+/gu, " ").trim();
	if (!cleaned) return { text: null, rejectedReason: "empty", truncated: false };
	if (PROMPT_INJECTION_RE.test(cleaned)) {
		return { text: null, rejectedReason: "prompt_injection_pattern", truncated: false };
	}
	if (cleaned.length > MAX_SUGGESTED_PROMPT_LENGTH) {
		return {
			text: cleaned.slice(0, MAX_SUGGESTED_PROMPT_LENGTH).trimEnd(),
			truncated: true,
		};
	}
	return { text: cleaned, truncated: false };
}

export function buildFallbackPrompts(displayName: PluginLocalizedText): readonly PluginLocalizedText[] {
	const [zh, en] = displayName;
	return [
		[
			`介绍「${zh}」包含的命令、技能与适用科研场景，不修改项目文件。`,
			`Introduce the commands, skills, and research workflows included in "${en}" without modifying project files.`,
		],
		[
			`列出「${zh}」支持的数据来源、引用格式与公开访问边界。`,
			`List the data sources, citation fields, and public access boundaries supported by "${en}".`,
		],
		[
			`检查当前项目下「${zh}」的可用性、所需账号状态与本地环境依赖。`,
			`Check availability, required account status, and local runtime dependencies for "${en}" in the current project.`,
		],
	];
}

export function normalizeSuggestedPrompts(
	rawPrompts: readonly (string | PluginLocalizedText)[],
	displayName: PluginLocalizedText,
): {
	readonly prompts: readonly PluginLocalizedText[];
	readonly warnings: readonly string[];
} {
	const warnings: string[] = [];
	const accepted: PluginLocalizedText[] = [];
	const seen = new Set<string>();

	for (const entry of rawPrompts) {
		const pair: PluginLocalizedText = Array.isArray(entry)
			? [String(entry[0] ?? ""), String(entry[1] ?? entry[0] ?? "")]
			: [String(entry ?? ""), String(entry ?? "")];
		const zhRes = sanitizePromptText(pair[0]);
		const enRes = sanitizePromptText(pair[1]);
		if (!zhRes.text || !enRes.text) {
			if (
				zhRes.rejectedReason === "prompt_injection_pattern" ||
				enRes.rejectedReason === "prompt_injection_pattern"
			) {
				warnings.push("Dropped suggestedPrompt matching prompt-injection pattern");
			}
			continue;
		}
		if (zhRes.truncated || enRes.truncated) {
			warnings.push(`Truncated oversized suggestedPrompt to ${MAX_SUGGESTED_PROMPT_LENGTH} characters`);
		}
		const dedupeKey = zhRes.text.toLowerCase();
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		accepted.push([zhRes.text, enRes.text]);
	}

	const fallbacks = buildFallbackPrompts(displayName);
	for (const fb of fallbacks) {
		if (accepted.length >= 3) break;
		const key = fb[0].toLowerCase();
		if (!seen.has(key)) {
			seen.add(key);
			accepted.push(fb);
		}
	}

	return { prompts: accepted, warnings };
}
