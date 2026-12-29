import { stripBom } from "@gyoungwe/drone-contracts";
import {
	NshHostError,
	type RemoteSkillCatalogItem,
	type SkillCatalogEntry,
	type SkillCatalogSourceInfo,
} from "../types";
import { CURATED_SKILL_SEEDS } from "./skills-catalog-seeds";
import { isValidSkillSlug } from "./skills-security";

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
		direction: "全学科科研",
		tier: "primary",
	},
	{
		id: "deepmind-science-skills",
		label: "Google DeepMind Science Skills",
		repo: "google-deepmind/science-skills",
		description: "生命科学数据库技能集（40 项：AlphaFold/AlphaGenome/ChEMBL/ClinVar/Ensembl/bioRxiv）。",
		license: "Apache-2.0",
		kind: "agentskills",
		homepage: "https://github.com/google-deepmind/science-skills",
		direction: "生命科学数据库",
		tier: "primary",
	},
	{
		id: "gptomics-bioskills",
		label: "GPTomics bioSkills",
		repo: "GPTomics/bioSkills",
		description: "生信多组学实战流程（60+ 项：RNA-seq/单细胞/变异检测/群体遗传，MIT 归档稳定快照）。",
		license: "MIT",
		kind: "agentskills",
		homepage: "https://github.com/GPTomics/bioSkills",
		direction: "生信多组学",
		tier: "primary",
		archived: true,
	},
	{
		id: "nvidia-bionemo",
		label: "NVIDIA BioNeMo Agent Toolkit",
		repo: "NVIDIA-BioNeMo/bionemo-agent-toolkit",
		description: "NVIDIA 官方生命科学、蛋白设计与 AI 制药技能集（43 项：折叠/对接/生成化学）。",
		license: "Apache-2.0",
		kind: "agentskills",
		homepage: "https://github.com/NVIDIA-BioNeMo/bionemo-agent-toolkit",
		direction: "生物分子与制药",
		tier: "primary",
		rootPrefix: "verified-plugins/nvidia-bionemo/skills/",
	},
	{
		id: "posit-skills",
		label: "Posit R & Quarto Skills",
		repo: "posit-dev/skills",
		description: "Posit 官方 R/ggplot2/Tidyverse/Quarto 统计与出版制图技能集（32 项）。",
		license: "MIT",
		kind: "claude-marketplace",
		homepage: "https://github.com/posit-dev/skills",
		direction: "R 统计与制图",
		tier: "primary",
	},
	{
		id: "ai-research-skills",
		label: "AI-Research-SKILLs",
		repo: "Orchestra-Research/AI-Research-SKILLs",
		description: "AI 与 Bio-ML 微调、评测、可解释性及科研实验工程技能集（96 项）。",
		license: "MIT",
		kind: "claude-marketplace",
		homepage: "https://github.com/Orchestra-Research/AI-Research-SKILLs",
		direction: "AI/ML 实验工程",
		tier: "primary",
	},
	{
		id: "k-dense-writer",
		label: "K-Dense Scientific Writer",
		repo: "K-Dense-AI/claude-scientific-writer",
		description: "科研论文、基金申请、同行评审、示意图与 PDF/DOCX/PPTX/XLSX 写作技能集（26 项）。",
		license: "MIT",
		kind: "claude-marketplace",
		homepage: "https://github.com/K-Dense-AI/claude-scientific-writer",
		direction: "论文与基金写作",
		tier: "primary",
	},
	{
		id: "skills-sh",
		label: "skills.sh Global Index",
		repo: "skills.sh",
		description: "Vercel agentskills 全网只读搜索索引（折叠兜底检索，按需审核安装）。",
		license: "MIT（技能按各自上游仓库许可）",
		kind: "skills-sh",
		homepage: "https://skills.sh",
		direction: "全网检索",
		tier: "fallback",
	},
] as const;

export interface LegacySkillSourceFallback {
	readonly repo: string;
	readonly kind: SkillCatalogSourceInfo["kind"];
	readonly license: string;
	readonly homepage: string;
}

export const LEGACY_SOURCE_REPO_MAP: Readonly<Record<string, LegacySkillSourceFallback>> = {
	"tooluniverse-skills": {
		repo: "mims-harvard/ToolUniverse",
		kind: "claude-marketplace",
		license: "Apache-2.0",
		homepage: "https://github.com/mims-harvard/ToolUniverse",
	},
	"anthropic-knowledge-work": {
		repo: "anthropics/knowledge-work-plugins",
		kind: "claude-marketplace",
		license: "Apache-2.0",
		homepage: "https://github.com/anthropics/knowledge-work-plugins",
	},
	"huggingface-skills": {
		repo: "huggingface/skills",
		kind: "claude-marketplace",
		license: "Apache-2.0",
		homepage: "https://github.com/huggingface/skills",
	},
	"clawbio-skills": {
		repo: "ClawBio/ClawBio",
		kind: "claude-marketplace",
		license: "MIT",
		homepage: "https://github.com/ClawBio/ClawBio",
	},
	"anthropic-life-sciences": {
		repo: "anthropics/life-sciences",
		kind: "claude-marketplace",
		license: "上游未声明 LICENSE（安装前请审阅）",
		homepage: "https://github.com/anthropics/life-sciences",
	},
	"anthropic-skills": {
		repo: "anthropics/skills",
		kind: "agentskills",
		license: "Apache-2.0",
		homepage: "https://github.com/anthropics/skills",
	},
	"openai-skills": {
		repo: "openai/skills",
		kind: "agentskills",
		license: "上游未声明 LICENSE（安装前请审阅）",
		homepage: "https://github.com/openai/skills",
	},
	"pi-packages": {
		repo: "pi.dev/packages",
		kind: "pi-packages",
		license: "公开索引",
		homepage: "https://pi.dev/packages",
	},
};

export function resolveSourceInfo(rawSource?: string): SkillCatalogSourceInfo {
	const key = rawSource?.trim() || "k-dense-scientific";
	const preset = PRESET_SKILL_CATALOG_SOURCES.find((s) => s.id === key);
	if (preset) return preset;
	const legacy = Object.hasOwn(LEGACY_SOURCE_REPO_MAP, key) ? LEGACY_SOURCE_REPO_MAP[key] : undefined;
	if (legacy) {
		return {
			id: "custom",
			label: key,
			repo: legacy.repo,
			description: `兼容旧源：${legacy.repo}`,
			license: legacy.license,
			kind: legacy.kind,
			homepage: legacy.homepage,
			direction: "兼容旧源",
		};
	}
	const m = SAFE_GITHUB_REPO_RE.exec(key);
	if (m?.[1] && m[2] && !key.includes("..")) {
		return {
			id: "custom",
			label: key,
			repo: key,
			description: `自定义 GitHub Skill 仓库：${key}`,
			license: "按仓库 LICENSE 核对",
			kind: "agentskills",
			homepage: `https://github.com/${key}`,
			direction: "自定义仓库",
		};
	}
	throw new NshHostError("INVALID_ARGS", `Unknown or invalid skill catalog source: ${key}`);
}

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
		version: bundle.commitSha ? bundle.commitSha.slice(0, 8) : "",
		summarySource: "original",
		summaryZh: meta.description || slug,
		summaryEn: meta.description || slug,
		detailMarkdown: skillText || meta.description,
		updatable: Boolean(bundle.sourceRepo),
		source: scope === "project" ? "project" : "user",
		removable: true,
	};
}

export function dedupeCatalogItems(items: readonly RawCatalogItem[]): RawCatalogItem[] {
	const seenIds = new Set<string>();
	const seenPaths = new Set<string>();
	const out: RawCatalogItem[] = [];
	for (const item of items) {
		const pathKey = `${item.sourceRepo.toLowerCase()}::${item.subdirPath.toLowerCase()}`;
		if (seenPaths.has(pathKey) || seenIds.has(item.id)) continue;
		seenPaths.add(pathKey);
		seenIds.add(item.id);
		out.push(item);
	}
	return out;
}

export function resolveUniqueSlug(
	baseSlug: string,
	category: string | null | undefined,
	usedSlugs: Set<string>,
): string {
	let slug = baseSlug;
	if (usedSlugs.has(slug) && category) {
		const candidate = `${category.toLowerCase()}-${slug}`.replaceAll(/[^a-z0-9._-]+/gu, "-");
		if (isValidSkillSlug(candidate) && !usedSlugs.has(candidate)) slug = candidate;
	}
	if (usedSlugs.has(slug)) {
		const prefix = category
			? `${category.toLowerCase()}-${baseSlug}`.replaceAll(/[^a-z0-9._-]+/gu, "-")
			: baseSlug;
		const root = isValidSkillSlug(prefix) ? prefix : baseSlug;
		for (let n = 2; n < 1000; n += 1) {
			const suffix = `-${n}`;
			const candidate = `${root.slice(0, Math.max(1, 128 - suffix.length))}${suffix}`;
			if (isValidSkillSlug(candidate) && !usedSlugs.has(candidate)) {
				slug = candidate;
				break;
			}
		}
	}
	usedSlugs.add(slug);
	return slug;
}
