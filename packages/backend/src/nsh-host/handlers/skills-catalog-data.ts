import { stripBom } from "@gyoungwe/drone-contracts";
import type { RemoteSkillCatalogItem, SkillCatalogEntry, SkillCatalogSourceInfo } from "../types";
import { CURATED_SKILL_SEEDS } from "./skills-catalog-seeds";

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
		id: "ai-research-skills",
		label: "AI-Research-SKILLs",
		repo: "Orchestra-Research/AI-Research-SKILLs",
		description: "AI 与 Bio-ML 微调、评测、可解释性及科研实验工程技能集（98 项，仅索引不预装）。",
		license: "MIT",
		kind: "claude-marketplace",
		homepage: "https://github.com/Orchestra-Research/AI-Research-SKILLs",
	},
	{
		id: "huggingface-skills",
		label: "Hugging Face Skills",
		repo: "huggingface/skills",
		description: "Hugging Face 官方 Datasets、HF Papers、模型训练与 Spaces 技能集（28 项，仅索引不预装）。",
		license: "Apache-2.0",
		kind: "claude-marketplace",
		homepage: "https://github.com/huggingface/skills",
	},
	{
		id: "clawbio-skills",
		label: "ClawBio Skills",
		repo: "ClawBio/ClawBio",
		description:
			"ClawBio 本地生信技能库（114 项，仅索引不预装；注意：含大量本地可执行脚本，安装前须严格审阅脚本清单）。",
		license: "MIT",
		kind: "claude-marketplace",
		homepage: "https://github.com/ClawBio/ClawBio",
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

export function getOfflineCuratedItems(source: SkillCatalogSourceInfo): RawCatalogItem[] {
	const seeds = CURATED_SKILL_SEEDS[source.id] ?? [];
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
	const norm = stripBom(raw).replaceAll("\r\n", "\n");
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
		summaryZh: meta.description || slug,
		summaryEn: meta.description || slug,
		detailMarkdown: skillText || meta.description,
		updatable: false,
		source: scope === "project" ? "project" : "user",
		removable: true,
	};
}
