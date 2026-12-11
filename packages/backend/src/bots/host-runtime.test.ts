import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoadSkillsResult } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { PiBotsDefinition, PiBotsStoreLibrary } from "../extensions/pi-bots-store";
import { resolveMainBotSkillsOverride } from "../services/session-codemode-and-tools";
import { resolveChildEffectiveCapabilities } from "../tools/subagent/child-mcp";
import { applyBotCapabilityPatch, resetBotCapabilityOverride } from "./capability-overrides";
import { bundledDigest } from "./catalog";
import { BotHostRuntime } from "./host-runtime";

const temps: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "drone-t913-host-runtime-"));
	temps.push(dir);
	return dir;
}

afterEach(async () => {
	while (temps.length) {
		const dir = temps.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

function makeBundledDef(id: string, sourcePath: string, content: string, skills: string[]): PiBotsDefinition {
	return {
		id,
		idDerived: false,
		name: id,
		description: `${id} bot`,
		tools: ["read"],
		skills,
		extensions: [],
		memoryAccess: { global: "read", project: "read" },
		permission: "ask",
		calls: "*",
		schedule: [],
		enabled: true,
		prompt: `You are ${id}.`,
		sourceKind: "bundled",
		sourcePath,
		sha256: bundledDigest(content),
		bundled: true,
		bundledVerified: false,
	};
}

const SAMPLE_SKILLS = [
	{
		name: "scanpy-single-cell",
		description: "Single-cell RNA-seq clustering with Scanpy",
		domain: "single-cell-omics",
		repository: "https://github.com/GPTomics/bioSkills",
	},
	{
		name: "pubmed-citation-hunt",
		description: "Search PubMed literature and read citations",
		domain: "literature-web",
	},
	{
		name: "obsidian-vault-curate",
		description: "Organize research notes in Obsidian vault",
		domain: "knowledge-base",
	},
	{
		name: "nature-reviewer",
		description: "Mock peer review and reproducibility audit",
		domain: "writing-review",
	},
	{
		name: "generic-helper",
		description: "General utility helper",
	},
] as const;

async function setupBundledRuntime() {
	const root = await makeTempDir();
	const agentDir = join(root, "agent");
	const bundledDir = join(root, "bundled");
	mkdirSync(bundledDir, { recursive: true });

	const files: Record<string, { content: string; skills: string[] }> = {
		main: { content: "---\nid: main\n---\nMain bot\n", skills: ["main-delegate", "main-deliver"] },
		analysis: { content: "---\nid: analysis\n---\nAnalysis bot\n", skills: ["differential-expression"] },
		literature: {
			content: "---\nid: literature\n---\nLiterature bot\n",
			skills: ["literature-quick-check"],
		},
		knowledge: { content: "---\nid: knowledge\n---\nKnowledge bot\n", skills: ["knowledge-search-check"] },
		review: { content: "---\nid: review\n---\nReview bot\n", skills: ["result-review"] },
	};
	const digests: Record<string, string> = {};
	const defs: PiBotsDefinition[] = [];
	for (const [id, spec] of Object.entries(files)) {
		const filePath = join(bundledDir, `${id}.md`);
		writeFileSync(filePath, spec.content, "utf8");
		digests[`${id}.md`] = bundledDigest(spec.content);
		defs.push(makeBundledDef(id, filePath, spec.content, spec.skills));
	}
	const fakeStore = {
		readBotRoster: () => defs.map((d) => ({ ...d, skills: [...d.skills], extensions: [...d.extensions] })),
	} as unknown as PiBotsStoreLibrary;

	const runtime = new BotHostRuntime({
		agentDir: () => agentDir,
		bundled: () => ({ dir: bundledDir, digests }),
		piBots: { store: async () => fakeStore },
		installedSkills: () => SAMPLE_SKILLS,
	});
	return { root, agentDir, runtime, botIds: Object.keys(files) };
}

describe("BotHostRuntime.readRoster auto-mapping", () => {
	it("auto-maps domain skills to specialist bots without breaking digest verification", async () => {
		const { runtime, botIds } = await setupBundledRuntime();
		const initial = await runtime.readRoster({ projectTrusted: false });
		const byId = new Map(initial.map((b) => [b.id, b]));

		for (const id of botIds) {
			expect(byId.get(id)?.bundled).toBe(true);
			expect(byId.get(id)?.bundledVerified).toBe(true);
			expect(byId.get(id)?.verificationError).toBeUndefined();
		}
		expect(byId.get("analysis")?.skills).toEqual(["differential-expression", "scanpy-single-cell"]);
		expect(byId.get("analysis")?.autoSkills).toEqual(["scanpy-single-cell"]);
		expect(byId.get("literature")?.skills).toEqual(["literature-quick-check", "pubmed-citation-hunt"]);
		expect(byId.get("knowledge")?.skills).toEqual(["knowledge-search-check", "obsidian-vault-curate"]);
		expect(byId.get("review")?.skills).toEqual(["result-review", "nature-reviewer"]);
		expect(byId.get("analysis")?.skills).not.toContain("generic-helper");
	});
});

describe("BotHostRuntime overrides & child session resolution", () => {
	it("applies lightweight overrides without copying .md, filters child skillsOverride, and resets cleanly", async () => {
		const { root, agentDir, runtime } = await setupBundledRuntime();
		await applyBotCapabilityPatch(
			agentDir,
			{ botId: "analysis", addSkills: ["generic-helper"], removeSkills: ["scanpy-single-cell"] },
			{
				isMain: false,
				defaultSkills: ["differential-expression", "scanpy-single-cell"],
				defaultExtensions: [],
			},
		);

		const overridden = await runtime.readRoster({ projectTrusted: false });
		const analysisAfter = overridden.find((b) => b.id === "analysis");
		expect(analysisAfter?.bundled).toBe(true);
		expect(analysisAfter?.bundledVerified).toBe(true);
		expect(analysisAfter?.hasCapabilityOverrides).toBe(true);
		expect(analysisAfter?.skills).toEqual(["differential-expression", "generic-helper"]);

		const childCaps = await resolveChildEffectiveCapabilities(
			{ botId: "analysis", canonicalCwd: root, skills: ["differential-expression"], extensions: [] },
			{ bots: runtime, projectTrusted: false },
		);
		expect(childCaps.skills).toEqual(["differential-expression", "generic-helper"]);
		const filtered = childCaps.skillsOverride?.({
			skills: [
				{ name: "differential-expression" },
				{ name: "scanpy-single-cell" },
				{ name: "generic-helper" },
				{ name: "pubmed-citation-hunt" },
			],
			diagnostics: [],
		} as unknown as LoadSkillsResult);
		expect(filtered?.skills.map((s) => s.name)).toEqual(["differential-expression", "generic-helper"]);

		await resetBotCapabilityOverride(agentDir, "analysis");
		const afterReset = (await runtime.readRoster({ projectTrusted: false })).find((b) => b.id === "analysis");
		expect(afterReset?.hasCapabilityOverrides).toBeUndefined();
		expect(afterReset?.skills).toEqual(["differential-expression", "scanpy-single-cell"]);
	});
});

describe("Main bot skillsOverride & bundled baseExtensions revert", () => {
	it("enforces main bot removedSkills in main-session skillsOverride and reverts extension overrides cleanly via baseExtensions", async () => {
		const { root, agentDir, runtime } = await setupBundledRuntime();
		await applyBotCapabilityPatch(
			agentDir,
			{ botId: "main", removeSkills: ["generic-helper"] },
			{ isMain: true, defaultSkills: [], defaultExtensions: [] },
		);

		const mainOverride = await resolveMainBotSkillsOverride(
			root,
			{ bots: runtime, projectTrusted: () => false },
			agentDir,
		);
		expect(mainOverride?.excludedSkillNames).toEqual(["generic-helper"]);
		const filtered = mainOverride?.apply({
			skills: [{ name: "main-delegate" }, { name: "scanpy-single-cell" }, { name: "generic-helper" }],
			diagnostics: [],
		} as unknown as LoadSkillsResult);
		expect(filtered?.skills.map((s) => s.name)).toEqual(["main-delegate", "scanpy-single-cell"]);

		await resetBotCapabilityOverride(agentDir, "main");
		expect(
			await resolveMainBotSkillsOverride(root, { bots: runtime, projectTrusted: () => false }, agentDir),
		).toBeUndefined();

		// Adding then removing a third-party extension on bundled analysis must use baseExtensions ([]) and clear overrides
		await applyBotCapabilityPatch(
			agentDir,
			{ botId: "analysis", addExtensions: ["pi-plot"] },
			{
				isMain: false,
				defaultSkills: ["differential-expression", "scanpy-single-cell"],
				defaultExtensions: [],
			},
		);
		const afterAdd = (await runtime.readRoster({ projectTrusted: false })).find((b) => b.id === "analysis");
		expect(afterAdd?.extensions).toEqual(["pi-plot"]);
		expect(afterAdd?.baseExtensions).toEqual([]);
		expect(afterAdd?.hasCapabilityOverrides).toBe(true);

		await applyBotCapabilityPatch(
			agentDir,
			{ botId: "analysis", removeExtensions: ["pi-plot"] },
			{
				isMain: false,
				defaultSkills: [...new Set([...(afterAdd?.baseSkills ?? []), ...(afterAdd?.autoSkills ?? [])])],
				defaultExtensions: [...(afterAdd?.baseExtensions ?? [])],
			},
		);
		const afterRevert = (await runtime.readRoster({ projectTrusted: false })).find(
			(b) => b.id === "analysis",
		);
		expect(afterRevert?.extensions).toEqual([]);
		expect(afterRevert?.hasCapabilityOverrides).toBeUndefined();
	});
});
