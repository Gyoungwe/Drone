import { describe, expect, it } from "vitest";
import { CURATED_RESEARCH_CONNECTORS } from "../nsh-host/handlers/connectors-catalog-data";
import { CURATED_SKILL_SEEDS } from "../nsh-host/handlers/skills-catalog-seeds";
import { PluginCommandIndex } from "./command-index";
import {
	getSciencePack,
	ISOLATED_SCIENCE_SKILLS,
	SCIENCE_PACKS,
	SCIENCE_SKILLS_COMMIT,
} from "./science-packs";
import { GOOGLE_DRIVE_OFFICIAL_MCP_URL, SCIENCE_PROVIDERS } from "./science-providers";

describe("6 open-source science packs & 37 verified skills", () => {
	it("covers exactly 37 unique google-deepmind/science-skills@370f8f33 skills (5+13+9+4+0+6=37)", () => {
		expect(SCIENCE_SKILLS_COMMIT).toBe("370f8f33");
		expect(SCIENCE_PACKS).toHaveLength(6);
		expect(SCIENCE_PACKS.map((p) => p.skills.length)).toEqual([5, 13, 9, 4, 0, 6]);

		const allSkills = SCIENCE_PACKS.flatMap((p) => p.skills);
		expect(allSkills).toHaveLength(37);
		expect(new Set(allSkills).size).toBe(37);

		const isolatedKeys = Object.keys(ISOLATED_SCIENCE_SKILLS);
		expect(isolatedKeys.sort()).toEqual(["credentials", "predictingthepast", "workflow_skill_creator"]);
		for (const isolated of isolatedKeys) {
			expect(allSkills).not.toContain(isolated);
		}
		expect(ISOLATED_SCIENCE_SKILLS.credentials.reason).toBe("isolated_host_account_wizard");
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
		const workspacePack = getSciencePack("workspace");
		const driveServer = workspacePack?.mcpServers.find((s) => s.id === "google-drive-remote");
		expect(driveServer?.url).toBe("https://drivemcp.googleapis.com/mcp/v1");

		const catalogDrive = CURATED_RESEARCH_CONNECTORS.find((c) => c.id === "google-drive-remote");
		expect(catalogDrive?.url).toBe("https://drivemcp.googleapis.com/mcp/v1");
		expect(SCIENCE_PROVIDERS.drive?.officialEndpoint).toBe("https://drivemcp.googleapis.com/mcp/v1");
	});

	it("maps deepmind-science-skills seeds to real upstream skill directories while keeping slug aliases", () => {
		const seeds = CURATED_SKILL_SEEDS["deepmind-science-skills"] ?? [];
		const bySlug = new Map(seeds.map((s) => [s[0], s[3]]));
		expect(bySlug.get("alphafold")).toBe("skills/alphafold_database_fetch_and_analyze");
		expect(bySlug.get("clinvar")).toBe("skills/clinvar_database");
	});

	it("indexes all builtin slash commands without conflict", () => {
		const index = new PluginCommandIndex();
		const all = index.listAll();
		expect(all.length).toBeGreaterThanOrEqual(17);
		const res = index.resolve("/citation-audit");
		expect(res.conflict).toBe(false);
		expect(res.matches[0]?.pluginKey).toBe("builtin:literature");
	});
});
