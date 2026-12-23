import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionFactory, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { registerRouter } from "../src/index.ts";
import { EXPANDED_ENTRY } from "../src/router/expand.ts";
import { SKILL_POLICY_CHANNEL, type SkillPolicyRequest } from "../src/router/skill-policy.ts";
import { setup, skillNames, writeSkill } from "./sdk-session.ts";

function statusContext(statuses: Array<{ key: string; text: string | undefined }>): ExtensionUIContext {
	return {
		setStatus: (key: string, text: string | undefined) => {
			statuses.push({ key, text });
		},
	} as ExtensionUIContext;
}

function routeWithToolChangeCapture(activeToolChanges: string[][]): ExtensionFactory {
	return (pi) => {
		const original = pi.setActiveTools.bind(pi);
		pi.setActiveTools = (names) => {
			activeToolChanges.push(names);
			original(names);
		};
		registerRouter(pi);
	};
}

async function addVelocitySkills(agentDir: string, reload: () => Promise<void>): Promise<void> {
	const frontmatter = "domain: single-cell-omics\n";
	await writeSkill(agentDir, "scvelo-velocity", "RNA velocity trajectory with scVelo.", frontmatter);
	await writeSkill(agentDir, "rna-velocity-plot", "Plot single-cell RNA velocity streams.", frontmatter);
	await writeSkill(agentDir, "cell-count-qc", "Quality control for single-cell count matrices.", frontmatter);
	await reload();
}

function expansionData(session: Awaited<ReturnType<typeof setup>>["session"]): unknown[] {
	return session.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom" && entry.customType === EXPANDED_ENTRY)
		.map((entry) => (entry as { data?: unknown }).data);
}

it("auto-unlocks Top 2 skills, handles L0 requests idempotently, and reports status", async () => {
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	const activeToolChanges: string[][] = [];
	const { session, faux, agentDir } = await setup([routeWithToolChangeCapture(activeToolChanges)], false, {
		provider: "antigravity",
		uiContext: statusContext(statuses),
	});
	await addVelocitySkills(agentDir, () => session.reload());
	faux.setResponses([fauxAssistantMessage("routed"), fauxAssistantMessage("loaded")]);
	await session.prompt("请做单细胞 RNA velocity trajectory 分析");

	const firstData = expansionData(session);
	expect(firstData).toHaveLength(1);
	expect(firstData[0]).toMatchObject({
		v: 1,
		domains: ["single-cell-omics"],
		via: "auto",
	});
	expect(firstData[0]).not.toHaveProperty("activated");
	const skills = (firstData[0] as { skills: string[] }).skills;
	expect(skills).toHaveLength(2);
	// Prompt Cache stability: systemPromptOptions.skills stays fixed at resident level;
	// newly unlocked skills are delivered in the turn-level drone-route-hint delta.
	expect(skillNames(session)).toEqual(["capability-directory", "research-vault"]);
	expect(activeToolChanges).toEqual([]);
	const routeHint = session.messages.find((message) => message.role === "custom");
	for (const skill of skills) expect(JSON.stringify(routeHint)).toContain(skill);
	expect(JSON.stringify(routeHint)).not.toContain("pi_capability_load");
	expect(JSON.stringify(routeHint)).toContain("capability_load");
	expect(JSON.stringify(routeHint)).toContain("tool_search");
	expect(statuses.at(-1)?.text).toContain("已加载能力：single-cell-omics");

	await session.prompt("记得加载能力");
	expect(expansionData(session)).toHaveLength(1);
	const explicitHint = session.messages.filter((message) => message.role === "custom").at(-1);
	expect(explicitHint).toMatchObject({
		details: { explicitCapabilityRequest: true, domains: ["single-cell-omics"] },
	});
	expect(statuses.at(-1)?.text).toContain("已加载能力：single-cell-omics");
});

it("returns native Pi deferred tools with a tool_search instruction and no activation", async () => {
	const routeExtension: ExtensionFactory = (pi) => {
		registerRouter(pi);
		pi.registerTool({
			name: "analysis_run",
			label: "Analysis run",
			description: "Run a deferred single-cell analysis.",
			parameters: Type.Object({}),
			exposure: "deferred",
			namespace: { name: "domain.single-cell-omics" },
			execute: async () => ({ content: [{ type: "text", text: "done" }], details: {} }),
		});
	};
	const { session, faux } = await setup([routeExtension], false, { provider: "antigravity" });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("capability_load", { domain: "single-cell-omics" }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("done"),
	]);

	await session.prompt("show this domain");
	const result = session.messages.find((message) => message.role === "toolResult");
	expect(JSON.stringify(result)).not.toContain("pi_analysis_run");
	expect(JSON.stringify(result)).toContain("analysis_run");
	expect(JSON.stringify(result)).toContain("tool_search");
	expect((result as { details?: Record<string, unknown> })?.details).not.toHaveProperty("activated");
	expect(JSON.stringify(session.messages)).toContain("capability_load");
});

it("does not index or auto-unlock a skill excluded by the session policy", async () => {
	const routeExtension: ExtensionFactory = (pi) => {
		pi.events.on(SKILL_POLICY_CHANNEL, (raw) => {
			(raw as SkillPolicyRequest).excludedSkills.push("restricted-analysis");
		});
		registerRouter(pi);
	};
	const { session, agentDir } = await setup([routeExtension]);
	await writeSkill(
		agentDir,
		"restricted-analysis",
		"Genome assembly and annotation analysis.",
		"domain: genomics\n",
	);
	await session.reload();
	await session.prompt("帮我进行基因组组装分析");

	const expanded = expansionData(session).at(-1) as { skills?: string[] } | undefined;
	expect(expanded?.skills).toEqual([]);
	expect(skillNames(session)).not.toContain("restricted-analysis");
});
