import { DOMAIN_TABLE } from "../router/domains.ts";

export type OfficialResearchSkillSourceId =
	| "nature"
	| "scientific"
	| "anthropic-office"
	| "openai-bio"
	| "bioskills";

export interface OfficialResearchSkillSource {
	readonly id: OfficialResearchSkillSourceId;
	readonly repository: string;
	readonly defaultLicense: string;
	readonly licenseFiles: readonly string[];
	/** Whether this source is included in default all-source checks/updates (defaults to true). */
	readonly active?: boolean;
	/** Whitelisted path prefixes for SKILL.md discovery (defaults to `["skills/"]`). */
	readonly allowedPathPrefixes?: readonly string[];
	/** Skill names explicitly excluded from this source (e.g. non-bio or superseded skills). */
	readonly excludedSkillNames?: readonly string[];
}

export const OFFICIAL_RESEARCH_SKILL_SOURCES: readonly OfficialResearchSkillSource[] = [
	{
		id: "nature",
		repository: "Yuan1z0825/nature-skills",
		defaultLicense: "Apache-2.0",
		licenseFiles: ["LICENSE"],
		allowedPathPrefixes: ["skills/"],
		excludedSkillNames: ["nature-rockmech", "nature-social-science"],
	},
	{
		id: "scientific",
		repository: "K-Dense-AI/scientific-agent-skills",
		defaultLicense: "MIT",
		licenseFiles: ["LICENSE.md"],
		allowedPathPrefixes: ["skills/"],
		excludedSkillNames: ["docx", "xlsx", "pptx", "pdf"],
	},
	{
		id: "anthropic-office",
		repository: "anthropics/skills",
		defaultLicense: "Apache-2.0",
		active: false,
		licenseFiles: [
			"skills/docx/LICENSE.txt",
			"skills/xlsx/LICENSE.txt",
			"skills/pptx/LICENSE.txt",
			"skills/pdf/LICENSE.txt",
		],
		allowedPathPrefixes: ["skills/docx/", "skills/xlsx/", "skills/pptx/", "skills/pdf/"],
	},
	{
		id: "openai-bio",
		repository: "openai/plugins",
		defaultLicense: "MIT",
		licenseFiles: ["plugins/ngs-analysis/.codex-plugin/plugin.json", "plugins/boltz-api-cli/LICENSE"],
		allowedPathPrefixes: ["plugins/ngs-analysis/skills/", "plugins/boltz-api-cli/skills/"],
	},
	{
		id: "bioskills",
		repository: "GPTomics/bioSkills",
		defaultLicense: "MIT",
		licenseFiles: ["LICENSE"],
		allowedPathPrefixes: [
			"comparative-genomics/",
			"phylogenetics/",
			"population-genetics/",
			"clinical-databases/",
			"variant-calling/",
			"microbiome/",
			"metagenomics/",
			"structural-biology/",
		],
	},
] as const;

/** Exact permissive license allowlist (14 wordings); unknown wordings are excluded by default. */
export const PERMISSIVE_LICENSES: readonly string[] = [
	"3 clause BSD license",
	"3-clause BSD license",
	"Apache License, Version 2.0",
	"Apache-2.0",
	"Apache-2.0 license",
	"BSD license",
	"BSD-2-Clause license",
	"BSD-3-Clause",
	"BSD-3-Clause license",
	"CC-BY-4.0",
	"MIT",
	"MIT License",
	"MIT license",
	"https://creativecommons.org/licenses/by/4.0/",
] as const;

const PERMISSIVE_LICENSE_SET: ReadonlySet<string> = new Set(PERMISSIVE_LICENSES);

/** Re-exported 15-domain table shared with the harness router. */
export const RESEARCH_SKILL_DOMAINS = DOMAIN_TABLE;

export function getOfficialResearchSkillSource(
	id: OfficialResearchSkillSourceId,
): OfficialResearchSkillSource {
	const found = OFFICIAL_RESEARCH_SKILL_SOURCES.find((source) => source.id === id);
	if (!found) throw new Error(`Unknown official research skill source: ${id}`);
	return found;
}

export function isPermissiveLicense(licenseText: string): boolean {
	return PERMISSIVE_LICENSE_SET.has(licenseText);
}

function frontmatterBlock(text: string): string | null {
	const normalized = text.replaceAll("\r\n", "\n");
	if (!normalized.startsWith("---\n")) return null;
	const end = normalized.indexOf("\n---", 3);
	if (end < 0) return null;
	return normalized.slice(4, end);
}

/** Read one top-level scalar from SKILL.md YAML frontmatter without evaluating YAML. */
export function frontmatterField(text: string, field: string): string | null {
	const block = frontmatterBlock(text);
	if (block === null) return null;
	const escaped = field.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
	const match = new RegExp(`^${escaped}:[ \\t]*(.*?)[ \\t]*$`, "mu").exec(block);
	const raw = match?.[1];
	if (!raw || raw[0] === "|" || raw[0] === ">") return null;
	const isQuoted =
		(raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) ||
		(raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2);
	const unquoted = (isQuoted ? raw.slice(1, -1) : raw).trim();
	return unquoted || null;
}

/**
 * Frontmatter `license:` takes precedence; otherwise inherit the repository default license.
 * If an explicit `license:` key is present in frontmatter but empty/multiline/unparseable,
 * fail closed (return `""`) rather than inheriting a permissive default license.
 */
export function resolveSkillLicense(skillMarkdown: string, sourceDefaultLicense: string): string {
	const block = frontmatterBlock(skillMarkdown);
	if (block !== null && /^license:[ \t]*/mu.test(block)) {
		return frontmatterField(skillMarkdown, "license") ?? "";
	}
	return sourceDefaultLicense;
}
