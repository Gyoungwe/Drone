import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { domainById, isMetaConversation } from "@gyoungwe/drone-contracts";
import { expect, it, vi } from "vitest";
import { classifyEntry, type IndexedEntry } from "./classify.ts";
import { createCapabilityEntry, skillEntries } from "./entries.ts";
import { rankSkills } from "./expand.ts";
import { registerLoadTool } from "./load-tool.ts";
import { createRouterState } from "./router.ts";

function readSkillDescription(skillPath: string): string {
	const raw = readFileSync(skillPath, "utf8");
	const frontmatter = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
	return frontmatter.match(/^\s*description:[ \t]*(.*?)[ \t]*$/m)?.[1]?.trim() ?? "";
}

function makeIndexedSkill(name: string, domain: string, description: string): IndexedEntry {
	return {
		...createCapabilityEntry({
			kind: "skill",
			name,
			description,
			path: `/skills/${name}/SKILL.md`,
			origin: "@gyoungwe/drone-harness",
			scope: "user",
			declaredDomain: domain,
			tools: [],
		}),
		domain,
		domainSource: "declared",
		brief: description,
	};
}

function buildMultiDomainEntries(): IndexedEntry[] {
	const skillsRoot = resolve(import.meta.dirname, "../../skills");
	const dePath = resolve(skillsRoot, "differential-expression/SKILL.md");
	const rigorPath = resolve(skillsRoot, "scientific-rigor-null-first/SKILL.md");
	const indexedSkills = skillEntries([
		{
			name: "differential-expression",
			description: readSkillDescription(dePath),
			filePath: dePath,
			baseDir: resolve(skillsRoot, "differential-expression"),
			sourceInfo: { source: "@gyoungwe/drone-harness", scope: "user" },
		} as never,
		{
			name: "scientific-rigor-null-first",
			description: readSkillDescription(rigorPath),
			filePath: rigorPath,
			baseDir: resolve(skillsRoot, "scientific-rigor-null-first"),
			sourceInfo: { source: "@gyoungwe/drone-harness", scope: "user" },
		} as never,
	]).map((entry) => classifyEntry(entry, {}));
	const tools: IndexedEntry[] = [
		classifyEntry(
			createCapabilityEntry({
				kind: "tool",
				name: "analysis_run",
				description: "Run differential expression adapter",
				origin: "@gyoungwe/pi-analysis",
				scope: "user",
				declaredDomain: "single-cell-omics",
				exposure: "deferred",
				tools: ["analysis_run"],
			}),
			{},
		),
		classifyEntry(
			createCapabilityEntry({
				kind: "tool",
				name: "research_ledger",
				description: "Workspace hypothesis-finding-citation research ledger",
				origin: "@gyoungwe/pi-inquiry",
				scope: "user",
				declaredDomain: "research-planning",
				exposure: "deferred",
				tools: ["research_ledger"],
			}),
			{},
		),
	];
	return [...indexedSkills, ...tools];
}

it("matches statistical permutation, null control, p-value, and FDR queries in stats-ml", () => {
	const statsMl = domainById("stats-ml");
	expect(statsMl).toBeDefined();
	for (const prompt of [
		"请用置换检验验证这个基因表达差异",
		"需要做零假设对照来排除假阳性",
		"Run a full-pipeline permutation test and check empirical p-value",
		"Compute null distribution and BH-FDR across 18000 genes",
	]) {
		expect(isMetaConversation(prompt)).toBe(false);
		expect(statsMl?.strong.test(prompt)).toBe(true);
	}
});

it("does not trigger stats-ml for casual chat or plain coding questions", () => {
	const statsMl = domainById("stats-ml");
	expect(statsMl).toBeDefined();
	for (const prompt of [
		"你好，今天天气怎么样",
		"总结一下",
		"帮我修一下这个 TypeScript import 报错",
		"帮我修一下 propValue 未定义的报错",
		"Why is mapValue undefined when reading tempValue in fdRead?",
		"git rebase 怎么解决冲突",
		"Explain how React useEffect cleanup works",
	]) {
		expect(statsMl?.strong.test(prompt)).toBe(false);
	}
});

it("recalls scientific-rigor-null-first and exposes research_ledger on multi-domain English capability_load", async () => {
	type LoadFn = (
		...args: unknown[]
	) => Promise<{ content: Array<{ text: string }>; details: { skills?: string[] } }>;
	let execute: LoadFn | undefined;
	const pi = {
		appendEntry: vi.fn(),
		registerTool: vi.fn((def: { execute: LoadFn }) => {
			execute = def.execute;
		}),
	} as unknown as ExtensionAPI;

	const state = createRouterState();
	state.entries = buildMultiDomainEntries();
	registerLoadTool(pi, state);

	const res = await execute?.(
		"call-1",
		{
			domains: ["single-cell-omics", "stats-ml"],
			query: "differential expression FDR multiple testing hypothesis discovery journal",
		},
		undefined,
		undefined,
		{ model: { provider: "google-ai-ultra" } },
	);
	expect(res?.details.skills).toContain("scientific-rigor-null-first");
	expect(res?.details.skills).toContain("differential-expression");
	const text = res?.content[0]?.text ?? "";
	expect(text).toContain("scientific-rigor-null-first");
	expect(text).toContain("## Domain tools & MCP");
	expect(text).toContain("research_ledger (use tool_search)");
});

it("applies per-domain declared fallback in rankSkills when one explicit domain matches and another does not", () => {
	const entries: IndexedEntry[] = [
		makeIndexedSkill("de-1", "single-cell-omics", "differential expression RNA-seq DESeq2"),
		makeIndexedSkill("de-2", "single-cell-omics", "differential expression volcano heatmap"),
		makeIndexedSkill("de-3", "single-cell-omics", "differential expression single-cell cluster"),
		makeIndexedSkill("stats-cn-only", "stats-ml", "纯中文统计严谨性规范"),
	];
	const picked = rankSkills(entries, {
		domains: ["single-cell-omics", "stats-ml"],
		query: "differential expression RNA-seq",
		maxSkills: 3,
	});
	expect(picked).toHaveLength(3);
	expect(picked.map((e) => e.name)).toContain("stats-cn-only");
});
