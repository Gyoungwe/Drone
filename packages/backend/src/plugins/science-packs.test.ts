import { expect, it } from "vitest";
import { CURATED_RESEARCH_CONNECTORS } from "../nsh-host/handlers/connectors-catalog-data";
import { CURATED_SKILL_SEEDS } from "../nsh-host/handlers/skills-catalog-seeds";
import { PluginCommandIndex } from "./command-index";
import {
	getSciencePack,
	ISOLATED_SCIENCE_SKILLS,
	RETIRED_SCIENCE_SKILLS,
	SCIENCE_PACKS,
	SCIENCE_SKILLS_COMMIT,
} from "./science-packs";
import { GOOGLE_DRIVE_OFFICIAL_MCP_URL, SCIENCE_PROVIDERS } from "./science-providers";
import { getScienceSkillLabel } from "./science-skill-labels";

const PARITY_NEW_SKILLS = [
	"citation_checker",
	"citation_check_viewer",
	"paper_finder",
	"paper_processing",
	"dataset_curator",
	"curated_dataset_viewer",
	"map_ncbi_taxonomy",
	"map_uberon",
	"alphagenome_model",
] as const;

it("covers all 45 unique skills (9+13+9+4+0+11), retires old AlphaGenome, and isolates credentials", () => {
	expect(SCIENCE_SKILLS_COMMIT).toBe("370f8f33");
	expect(SCIENCE_PACKS).toHaveLength(6);
	expect(SCIENCE_PACKS.map((p) => p.skills.length)).toEqual([9, 13, 9, 4, 0, 11]);

	const allSkills = SCIENCE_PACKS.flatMap((p) => p.skills);
	expect(allSkills).toHaveLength(46);
	expect(new Set(allSkills).size).toBe(45);

	expect(getSciencePack("literature")?.skills).toEqual(
		expect.arrayContaining(["citation_checker", "citation_check_viewer", "paper_finder", "paper_processing"]),
	);
	expect(getSciencePack("compute")?.skills).toEqual(
		expect.arrayContaining([
			"dataset_curator",
			"curated_dataset_viewer",
			"paper_processing",
			"map_ncbi_taxonomy",
			"map_uberon",
		]),
	);
	expect(getSciencePack("genomics")?.skills).toContain("alphagenome_model");
	expect(allSkills).not.toContain("alphagenome_single_variant_analysis");
	expect(RETIRED_SCIENCE_SKILLS.alphagenome_single_variant_analysis.supersededBy).toBe("alphagenome_model");

	const isolatedKeys = Object.keys(ISOLATED_SCIENCE_SKILLS);
	expect(isolatedKeys.sort()).toEqual(["credentials", "predictingthepast", "workflow_skill_creator"]);
	for (const isolated of isolatedKeys) expect(allSkills).not.toContain(isolated);
	expect(ISOLATED_SCIENCE_SKILLS.credentials.reason).toBe("isolated_host_account_wizard");
});

it("provides bilingual ZH/EN labels for every science pack skill including all 9 parity skills", () => {
	const allUnique = new Set([...SCIENCE_PACKS.flatMap((p) => p.skills), ...PARITY_NEW_SKILLS]);
	for (const skillId of allUnique) {
		const label = getScienceSkillLabel(skillId);
		expect(label, `missing label for ${skillId}`).toBeDefined();
		expect(label?.name[0].trim().length).toBeGreaterThan(0);
		expect(label?.name[1].trim().length).toBeGreaterThan(0);
		expect(label?.summary[0].trim().length).toBeGreaterThan(5);
		expect(label?.summary[1].trim().length).toBeGreaterThan(5);
	}
});

it("provides 18 non-empty Chinese and English one-click example prompts (3 per pack)", () => {
	const allPrompts = SCIENCE_PACKS.flatMap((p) => p.prompts);
	expect(allPrompts).toHaveLength(18);
	for (const pack of SCIENCE_PACKS) {
		expect(pack.prompts).toHaveLength(3);
		for (const [zh, en] of pack.prompts) {
			expect(zh.trim().length).toBeGreaterThan(10);
			expect(en.trim().length).toBeGreaterThan(10);
		}
	}
});

it("uses official Google Drive MCP endpoint in both science-packs and connectors-catalog-data", () => {
	expect(GOOGLE_DRIVE_OFFICIAL_MCP_URL).toBe("https://drivemcp.googleapis.com/mcp/v1");
	const driveServer = getSciencePack("workspace")?.mcpServers.find((s) => s.id === "google-drive-remote");
	expect(driveServer?.url).toBe("https://drivemcp.googleapis.com/mcp/v1");
	const catalogDrive = CURATED_RESEARCH_CONNECTORS.find((c) => c.id === "google-drive-remote");
	expect(catalogDrive?.url).toBe("https://drivemcp.googleapis.com/mcp/v1");
	expect(SCIENCE_PROVIDERS.drive?.officialEndpoint).toBe("https://drivemcp.googleapis.com/mcp/v1");
});

it("maps deepmind-science-skills seeds and indexes all builtin slash commands without conflict", () => {
	const seeds = CURATED_SKILL_SEEDS["deepmind-science-skills"] ?? [];
	const bySlug = new Map(seeds.map((s) => [s[0], s[3]]));
	expect(bySlug.get("alphafold")).toBe("skills/alphafold_database_fetch_and_analyze");
	expect(bySlug.get("clinvar")).toBe("skills/clinvar_database");

	const index = new PluginCommandIndex();
	expect(index.listAll().length).toBeGreaterThanOrEqual(17);
	const res = index.resolve("/citation-audit");
	expect(res.conflict).toBe(false);
	expect(res.matches[0]?.pluginKey).toBe("builtin:literature");
	expect(res.matches[0]?.dto.skillIds).toContain("citation_checker");
});
