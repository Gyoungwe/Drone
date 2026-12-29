/**
 * T769 H1: one domain table (pi-research-skills' `research-skill-sources.json`), loud diagnostics for unknown
 * declared domains, and `metadata.pin`. Unit tests plus plain-Pi contract tests.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { DOMAIN_TABLE, DOMAINS } from "@gyoungwe/drone-contracts";
import { describe, expect, it, vi } from "vitest";
import { classifyEntry, diagnosticLines } from "../src/router/classify.ts";
import { skillEntries } from "../src/router/entries.ts";
import { ruleHint } from "../src/router/hint.ts";
import { tempDir } from "./helpers.ts";
import { setup, skillNames, writeSkill } from "./sdk-session.ts";

/** The `domains` list of pi-research-skills/research-skill-sources.json, in order. */
const SOURCE_IDS = [
	"single-cell-omics",
	"genomics",
	"chem-protein-drug",
	"stats-ml",
	"imaging-medical",
	"physics-geo-materials",
	"data-compute",
	"figures-presentation",
	"literature-web",
	"bio-databases",
	"writing-review",
	"research-planning",
	"lab-engineering",
	"knowledge-base",
	"external-apps",
];

async function skillAt(dir: string, name: string, frontmatter: string) {
	const file = await writeSkill(dir, name, `${name} skill.`, frontmatter);
	const [entry] = skillEntries([
		{
			name,
			description: `${name} skill.`,
			filePath: file,
			baseDir: join(file, ".."),
			sourceInfo: { path: file, source: "local", scope: "user", origin: "top-level" },
			disableModelInvocation: false,
		},
	]);
	if (!entry) throw new Error("no entry");
	return entry;
}

describe("domain table", () => {
	it("is the skill-sources table: same 15 ids in order, labels used as names", () => {
		expect(DOMAIN_TABLE.map((domain) => domain.id)).toEqual(SOURCE_IDS);
		expect(DOMAINS.map((domain) => domain.id)).toEqual(SOURCE_IDS);
		expect(DOMAINS.find((domain) => domain.id === "research-planning")?.name).toBe("研究规划");
	});

	it("drives the rule layer with the shared ids", () => {
		expect(ruleHint("帮我做单细胞聚类")?.domains).toEqual(["single-cell-omics"]);
		expect(ruleHint("把结果存进 Obsidian 知识库")?.domains).toEqual(["knowledge-base"]);
		expect(ruleHint("Use AlphaGenome to score chr11:5226929:C>T and check GTEx eQTLs")?.domains).toContain(
			"genomics",
		);
		expect(ruleHint("Check ClinVar, gnomAD, dbSNP, JASPAR, and Uberon taxonomy")?.domains).toContain(
			"genomics",
		);
		expect(
			ruleHint("Search OpenAlex, bioRxiv, Europe PMC and run paper-finder for fulltext")?.domains,
		).toContain("literature-web");
		expect(ruleHint("帮我做一下DOI核验")?.domains).toContain("literature-web");
		expect(ruleHint("帮我做文献数据策展与结构化抽取并校验 provenance")?.domains).toContain("data-compute");
		expect(ruleHint("Run dataset curation and extract a structured dataset")?.domains).toContain(
			"data-compute",
		);
		expect(ruleHint("查一下 openFDA 药物不良反应和 OpenTargets 靶点")?.domains).toContain("imaging-medical");
	});
});

describe("skill frontmatter", () => {
	it("accepts the ids skills declare (research-planning, knowledge-base) and reads metadata.pin", async () => {
		const dir = await tempDir();
		const entry = await skillAt(
			dir,
			"research-workflow",
			"metadata:\n  pin: true\n  domain: research-planning\n",
		);
		expect(entry).toMatchObject({ declaredDomain: "research-planning", pinned: true });
		expect(classifyEntry(entry, {})).toMatchObject({ domain: "research-planning", domainSource: "declared" });
		expect(classifyEntry(entry, {}).diagnostics).toBeUndefined();
		const plain = await skillAt(dir, "plain-skill", "metadata:\n  pin: false\n");
		expect(plain.pinned).toBeUndefined();
	});

	it("diagnoses an unknown declared or manual domain instead of dropping it silently", async () => {
		const dir = await tempDir();
		const entry = await skillAt(dir, "old-ids", 'metadata:\n  domain: "Single Cell"\n');
		const indexed = classifyEntry(entry, { "skill:old-ids": "knowledge" });
		expect(indexed.domainSource).not.toBe("declared");
		expect(indexed.diagnostics).toEqual([
			'unknown declared domain "Single Cell"',
			'unknown override domain "knowledge"',
		]);
		expect(diagnosticLines([indexed])[0]).toMatch(
			/^skill:old-ids: unknown declared domain "Single Cell" \(known: single-cell-omics/,
		);
	});
});

/** Captures `ctx.ui.notify` warnings from inside the session. */
function noticeSpy(notices: string[]): ExtensionFactory {
	return (pi) => {
		pi.on("session_start", async (_event, ctx) => {
			vi.spyOn(ctx.ui, "notify").mockImplementation((message, type) => {
				if (type === "warning") notices.push(message);
			});
		});
	};
}

it("lists a pinned skill at level 0 in every turn", async () => {
	const { session, faux, agentDir } = await setup();
	await writeSkill(agentDir, "lab-notebook-pin", "Lab notebook conventions.", "metadata:\n  pin: true\n");
	await session.reload();
	faux.setResponses([fauxAssistantMessage("ok")]);
	await session.prompt("你好");
	expect(skillNames(session)).toContain("lab-notebook-pin");
	expect(skillNames(session)).not.toContain("volcano-plot-figures");
});

it("warns once about an unknown declared domain and marks the entry in the index", async () => {
	const notices: string[] = [];
	const { session, faux, agentDir, indexDir } = await setup([noticeSpy(notices)]);
	await writeSkill(agentDir, "legacy-domain", "Legacy skill.", "metadata:\n  domain: single-cell\n");
	await session.reload();
	faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
	await session.prompt("hi");
	await session.prompt("hi again");
	expect(
		notices.filter((notice) => notice.includes('skill:legacy-domain: unknown declared domain "single-cell"')),
	).toHaveLength(1);
	const index = JSON.parse(await readFile(join(indexDir, "index.json"), "utf8")) as {
		entries: { key: string; diagnostics?: string[] }[];
	};
	expect(index.entries.find((entry) => entry.key === "skill:legacy-domain")?.diagnostics).toEqual([
		'unknown declared domain "single-cell"',
	]);
});
