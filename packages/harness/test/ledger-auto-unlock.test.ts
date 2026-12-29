import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionFactory, Skill } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { HARNESS_PROMPT_SECTION, registerPromptExtension, registerRouter } from "../src/index.ts";
import { DOMAIN_AUTO_UNLOCK_TOOLS, unlockDeferredDomainTools } from "../src/router/auto-unlock.ts";
import { classifyEntry, type IndexedEntry } from "../src/router/classify.ts";
import { createCapabilityEntry } from "../src/router/entries.ts";
import { domainCatalogEntries } from "../src/router/expand.ts";
import { SLIDES_TOOLS } from "../src/slides/params.ts";
import { setup } from "./sdk-session.ts";

const LEDGER_DOMAINS = [
	"single-cell-omics",
	"genomics",
	"stats-ml",
	"data-compute",
	"research-planning",
	"literature-web",
] as const;

function makeLedgerExtension(activeToolLog: string[][], promptSections?: string[], skillsLog?: string[]) {
	const extension: ExtensionFactory = (pi) => {
		registerPromptExtension(pi);
		const origSetActive = pi.setActiveTools.bind(pi);
		pi.setActiveTools = (names) => {
			activeToolLog.push([...names]);
			origSetActive(names);
		};
		registerRouter(pi);
		pi.registerTool({
			name: "research_ledger",
			label: "Research Ledger",
			description: "Workspace hypothesis-finding-citation research ledger",
			parameters: Type.Object({}),
			exposure: "deferred",
			namespace: { name: "domain.research-planning" },
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		});
		if (promptSections || skillsLog) {
			pi.on("before_agent_start", (event) => {
				promptSections?.push(event.systemPromptOptions?.sections?.[HARNESS_PROMPT_SECTION] ?? "");
				skillsLog?.push(
					JSON.stringify(
						(event.systemPromptOptions?.skills ?? []).map((s: Skill) => ({
							name: s.name,
							description: s.description,
							filePath: s.filePath,
						})),
					),
				);
				return undefined;
			});
		}
	};
	return extension;
}

it("maps all 6 scientific domains to research_ledger while preserving Stage 2 and figures-presentation tools", () => {
	expect(DOMAIN_AUTO_UNLOCK_TOOLS["figures-presentation"]).toEqual(SLIDES_TOOLS);
	for (const domain of LEDGER_DOMAINS) {
		expect(DOMAIN_AUTO_UNLOCK_TOOLS[domain]).toContain("research_ledger");
	}
	expect(DOMAIN_AUTO_UNLOCK_TOOLS["data-compute"]).toEqual([
		"bio_environment",
		"ssh_hosts",
		"research_ledger",
	]);
	expect(DOMAIN_AUTO_UNLOCK_TOOLS["literature-web"]).toEqual([
		"literature_search",
		"citation_verify",
		"research_ledger",
	]);
});

it("exposes research_ledger and research_ledger_read in domainCatalogEntries for all 6 scientific domains", () => {
	const entries: IndexedEntry[] = [
		classifyEntry(
			createCapabilityEntry({
				kind: "tool",
				name: "research_ledger",
				description: "Record hypotheses and findings",
				origin: "@gyoungwe/pi-inquiry",
				scope: "user",
				declaredDomain: "research-planning",
				exposure: "deferred",
				tools: ["research_ledger"],
			}),
			{},
		),
		classifyEntry(
			createCapabilityEntry({
				kind: "tool",
				name: "research_ledger_read",
				description: "Read research ledger",
				origin: "@gyoungwe/pi-inquiry",
				scope: "user",
				declaredDomain: "research-planning",
				exposure: "deferred",
				tools: ["research_ledger_read"],
			}),
			{},
		),
	];
	for (const domain of LEDGER_DOMAINS) {
		const names = domainCatalogEntries(entries, new Set([domain])).map((e) => e.name);
		expect(names).toContain("research_ledger");
		expect(names).toContain("research_ledger_read");
	}
});

it("respects isToolAllowedByPolicy when unlocking research_ledger", () => {
	let active = ["read", "bash"];
	const fakePi = {
		getAllTools: () => [{ name: "read" }, { name: "bash" }, { name: "research_ledger" }],
		getActiveTools: () => active,
		setActiveTools: (next: string[]) => {
			active = next;
		},
	} as unknown as ExtensionAPI;

	const blocked = unlockDeferredDomainTools(fakePi, ["single-cell-omics"], undefined, {
		allowedTools: ["read", "bash"],
	});
	expect(blocked).toEqual([]);
	expect(active).not.toContain("research_ledger");

	const denied = unlockDeferredDomainTools(fakePi, ["literature-web"], undefined, {
		disabledTools: ["research_ledger"],
	});
	expect(denied).toEqual([]);
	expect(active).not.toContain("research_ledger");

	const allowed = unlockDeferredDomainTools(fakePi, ["single-cell-omics"], undefined, {
		allowedTools: ["read", "bash", "research_ledger"],
	});
	expect(allowed).toEqual(["research_ledger"]);
	expect(active).toContain("research_ledger");
});

it("auto-unlocks research_ledger for DESeq2 volcano plot prompt", async () => {
	const activeToolLog: string[][] = [];
	const { session, faux } = await setup([makeLedgerExtension(activeToolLog)], false);
	faux.setResponses([fauxAssistantMessage("running DESeq2")]);

	await session.prompt("帮我跑一下 DESeq2 差异分析并画火山图");
	expect(activeToolLog.some((tools) => tools.includes("research_ledger"))).toBe(true);
});

it("auto-unlocks research_ledger for paper reading summary prompt", async () => {
	const activeToolLog: string[][] = [];
	const { session, faux } = await setup([makeLedgerExtension(activeToolLog)], false);
	faux.setResponses([fauxAssistantMessage("reading paper")]);

	await session.prompt("读下这篇论文并总结结论");
	expect(activeToolLog.some((tools) => tools.includes("research_ledger"))).toBe(true);
});

it("unlocks 0 tools and preserves byte-identical Level-0 system prompt prefix on React Q&A", async () => {
	const activeToolLog: string[][] = [];
	const promptSections: string[] = [];
	const skillsLog: string[] = [];
	const { session, faux } = await setup(
		[makeLedgerExtension(activeToolLog, promptSections, skillsLog)],
		false,
	);
	faux.setResponses([
		fauxAssistantMessage("React useEffect cleanup explanation"),
		fauxAssistantMessage("DESeq2 follow-up"),
	]);

	await session.prompt("你好，帮我解释一下 React useEffect 清理函数");
	expect(activeToolLog).toEqual([]);

	await session.prompt("帮我跑一下 DESeq2 差异分析并画火山图");
	expect(activeToolLog.some((tools) => tools.includes("research_ledger"))).toBe(true);
	expect(promptSections).toHaveLength(2);
	expect(promptSections[0]).toBeTruthy();
	expect(promptSections[1]).toBe(promptSections[0]);
	expect(skillsLog[1]).toBe(skillsLog[0]);
});
