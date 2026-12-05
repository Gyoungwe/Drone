import { describe, expect, it } from "vitest";
import { MCP_PRESETS } from "./mcp";
import {
	isNonBioDefaultHiddenSkill,
	NON_BIO_DEFAULT_HIDDEN_SKILLS,
	RESEARCH_SKILL_SOURCES,
	researchSkillProfile,
} from "./research-skills";

const PERMISSIVE_RE =
	/^(?:MIT|Apache|BSD|3[- ]clause BSD|CC-BY-4\.0|https:\/\/creativecommons\.org\/licenses\/by\/4\.0\/)/iu;

const EXPECTED_NON_BIO_22 = [
	"astropy",
	"cirq",
	"pennylane",
	"qiskit",
	"qutip",
	"fluidsim",
	"openpiv",
	"pymatgen",
	"simpy",
	"lab-hardware-cad",
	"geomaster",
	"geopandas",
	"usfiscaldata",
	"market-research-reports",
	"pufferlib",
	"stable-baselines3",
	"aeon",
	"timesfm-forecasting",
	"matlab",
	"consciousness-council",
	"paperclip",
	"iso-standards-readiness",
] as const;

describe("T811a bio-curated MCP presets", () => {
	it("places the 6 curated bioinformatics presets first with pinned versions and exposures", () => {
		const topSix = MCP_PRESETS.slice(0, 6);
		expect(topSix.map((p) => p.id)).toEqual([
			"biomcp",
			"tooluniverse",
			"pubmed",
			"jupyter",
			"r-mcptools",
			"galaxy",
		]);
		for (const preset of topSix) {
			expect(preset.category).toBe("bioinformatics");
			expect(preset.label.zh.length).toBeGreaterThan(0);
			expect(preset.label.en.length).toBeGreaterThan(0);
			expect(preset.description.zh.length).toBeGreaterThan(0);
			expect(preset.description.en.length).toBeGreaterThan(0);
			expect(preset.license).toMatch(/^(?:MIT|Apache-2\.0|BSD-3-Clause)$/u);
		}
		const byId = new Map(topSix.map((p) => [p.id, p]));
		expect(byId.get("biomcp")?.server).toEqual({
			command: "uvx",
			args: ["--from", "biomcp-cli==0.9.3", "biomcp", "serve"],
			exposure: "deferred",
		});
		expect(byId.get("tooluniverse")?.server).toEqual({
			command: "uvx",
			args: ["--from", "tooluniverse==1.5.13", "tooluniverse-smcp-stdio", "--compact-mode"],
			exposure: "codemode",
		});
		expect(byId.get("pubmed")?.server).toEqual({
			command: "npx",
			args: ["-y", "@cyanheads/pubmed-mcp-server@2.12.5"],
			exposure: "deferred",
		});
		expect(byId.get("jupyter")?.server).toEqual({
			command: "uvx",
			args: ["jupyter-mcp-server==2.2.6"],
			exposure: "deferred",
		});
		expect(byId.get("r-mcptools")?.server).toEqual({
			command: "Rscript",
			args: ["-e", "mcptools::mcp_server()"],
			exposure: "deferred",
		});
		expect(byId.get("galaxy")?.server).toEqual({
			command: "uvx",
			args: ["galaxy-mcp==1.12.0"],
			exposure: "deferred",
		});
	});
});

describe("T811d research skill lockfile compliance and deduplication", () => {
	it("has zero duplicate skill names across all locked sources and only permissive bundled non-academic licenses", () => {
		const seen = new Map<string, string>();
		for (const source of RESEARCH_SKILL_SOURCES) {
			expect(source.commit).toMatch(/^[0-9a-f]{40}$/u);
			expect(source.archiveSha256).toMatch(/^[0-9a-f]{64}$/u);
			for (const skill of source.skills) {
				expect(seen.has(skill.name), `duplicate skill name: ${skill.name}`).toBe(false);
				seen.set(skill.name, source.id);
				if (source.id !== "academic" && skill.bundled) {
					expect(
						PERMISSIVE_RE.test(skill.license),
						`non-permissive bundled license for ${source.id}/${skill.name}: ${skill.license}`,
					).toBe(true);
				}
			}
		}
	});

	it("pins anthropic-office, upgraded nature, openai-bio (excluding life-science-research), and bioskills", () => {
		const byId = new Map(RESEARCH_SKILL_SOURCES.map((s) => [s.id, s]));

		const office = byId.get("anthropic-office");
		expect(office?.commit).toBe("c82f95bc9d46711013adb11f692bcd915f559ce0");
		expect(office?.license).toBe("Apache-2.0");
		expect(office?.licenseFiles).toEqual([
			"skills/docx/LICENSE.txt",
			"skills/xlsx/LICENSE.txt",
			"skills/pptx/LICENSE.txt",
			"skills/pdf/LICENSE.txt",
		]);
		expect(office?.skills.map((s) => s.name).sort()).toEqual(["docx", "pdf", "pptx", "xlsx"]);

		const nature = byId.get("nature");
		expect(nature?.commit).toBe("6a259d65ec230815560d67dec4f56154a4cfbd49");
		expect(researchSkillProfile("nature-paper-trans")?.bundled).toBe(true);
		expect(researchSkillProfile("nature-paper-xray")?.bundled).toBe(true);
		expect(researchSkillProfile("nature-paper2word")?.bundled).toBe(true);
		expect(researchSkillProfile("nature-rockmech")?.bundled).toBe(false);
		expect(researchSkillProfile("nature-social-science")?.bundled).toBe(false);

		const openaiBio = byId.get("openai-bio");
		expect(openaiBio?.commit).toBe("981b02c0c44058b595f3b4180002c3ae3c806d40");
		expect(openaiBio?.skills).toHaveLength(26);
		expect(openaiBio?.skills.some((s) => s.path.includes("life-science-research"))).toBe(false);

		const bioskills = byId.get("bioskills");
		expect(bioskills?.commit).toBe("d91ed3d563019e649dc854c56ccd62551359488a");
		expect(bioskills?.skills).toHaveLength(41);
	});

	it("marks the exact 22 non-bio scientific skills plus 2 non-bio nature skills as default hidden", () => {
		for (const name of EXPECTED_NON_BIO_22) {
			expect(isNonBioDefaultHiddenSkill(name)).toBe(true);
			expect(isNonBioDefaultHiddenSkill(`skill:${name}`)).toBe(true);
		}
		expect(isNonBioDefaultHiddenSkill("nature-rockmech")).toBe(true);
		expect(isNonBioDefaultHiddenSkill("nature-social-science")).toBe(true);
		expect(NON_BIO_DEFAULT_HIDDEN_SKILLS.size).toBe(24);
		expect(isNonBioDefaultHiddenSkill("scanpy")).toBe(false);
		expect(isNonBioDefaultHiddenSkill("docx")).toBe(false);
	});
});
