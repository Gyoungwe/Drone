/**
 * Wave 2-A regression suite:
 * - Multi-turn Prompt Cache prefix stability (`sections["drone-harness"]` and `skills` 100% byte-identical)
 * - Diff-only `drone-route-hint` + `context` hook deduplication (<= 1 latest in model context, 0 tail on short Q&A)
 * - Zero idle MCP broadcasting on ordinary Q&A / non-connector turns
 */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory, Skill } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import {
	HARNESS_PROMPT_SECTION,
	HINT_MESSAGE,
	registerPromptExtension,
	registerRouter,
} from "../src/index.ts";
import { ANSWER_MODE_DELTA_CUSTOM_TYPE } from "../src/prompt/index.ts";
import { classifyEntry, type IndexedEntry } from "../src/router/classify.ts";
import { createCapabilityEntry } from "../src/router/entries.ts";
import { mcpHintLine } from "../src/router/render.ts";
import { stripOlderRouteHints } from "../src/router/route-message.ts";
import { setup, writeSkill } from "./sdk-session.ts";

function makeMcpEntry(name: string, domain: string): IndexedEntry {
	return classifyEntry(
		createCapabilityEntry({
			kind: "mcp",
			name,
			description: `MCP server ${name}`,
			origin: "mcp",
			scope: "user",
			declaredDomain: domain,
			exposure: "deferred",
			readiness: "registered",
			tools: [`mcp__${name.replaceAll("-", "_")}__query`],
		}),
		{},
	);
}

function makeCacheProbeExtension() {
	const sections: string[] = [];
	const skills: string[] = [];
	const contextHintCounts: number[] = [];
	const contextAnswerDeltas: Array<string | undefined> = [];

	const extension: ExtensionFactory = (pi) => {
		registerPromptExtension(pi);
		registerRouter(pi);
		pi.on("before_agent_start", (event) => {
			sections.push(event.systemPromptOptions?.sections?.[HARNESS_PROMPT_SECTION] ?? "");
			skills.push(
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
		pi.on("context", (event) => {
			const hints = event.messages.filter((m) => m.role === "custom" && m.customType === HINT_MESSAGE);
			contextHintCounts.push(hints.length);
			const delta = event.messages.find(
				(m) => m.role === "custom" && m.customType === ANSWER_MODE_DELTA_CUSTOM_TYPE,
			);
			contextAnswerDeltas.push(
				delta && "content" in delta && typeof delta.content === "string" ? delta.content : undefined,
			);
			return undefined;
		});
	};
	return { extension, sections, skills, contextHintCounts, contextAnswerDeltas };
}

function makeDedupProbeExtension() {
	const contextHintCounts: number[] = [];
	const latestHintContents: string[] = [];

	const extension: ExtensionFactory = (pi) => {
		registerRouter(pi);
		pi.on("context", (event) => {
			const hints = event.messages.filter((m) => m.role === "custom" && m.customType === HINT_MESSAGE);
			contextHintCounts.push(hints.length);
			const last = hints.at(-1);
			if (last && "content" in last && typeof last.content === "string")
				latestHintContents.push(last.content);
			return undefined;
		});
	};
	return { extension, contextHintCounts, latestHintContents };
}

function routeHintsIn(messages: readonly { role?: string; customType?: string }[]) {
	return messages.filter((m) => m.role === "custom" && m.customType === HINT_MESSAGE);
}

it("keeps sections['drone-harness'] and systemPromptOptions.skills 100% byte-identical across 3 turns", async () => {
	const probe = makeCacheProbeExtension();
	const { session, faux, agentDir } = await setup([probe.extension], false);
	await writeSkill(
		agentDir,
		"scvelo-velocity",
		"RNA velocity trajectory with scVelo.",
		"domain: single-cell-omics\n",
	);
	await session.reload();
	faux.setResponses([
		fauxAssistantMessage("turn 1 short answer"),
		fauxAssistantMessage("turn 2 academic analysis"),
		fauxAssistantMessage("turn 3 short answer"),
	]);

	await session.prompt("你好");
	expect(routeHintsIn(session.messages)).toHaveLength(0);

	await session.prompt("请从学术文献和机制证据角度，系统分析单细胞聚类与 RNA velocity 轨迹推断的方法学差异");
	const hintsAfterTurn2 = routeHintsIn(session.messages);
	expect(hintsAfterTurn2).toHaveLength(1);
	expect(JSON.stringify(hintsAfterTurn2[0])).toContain("single-cell-omics");
	expect(JSON.stringify(hintsAfterTurn2[0])).toContain("scvelo-velocity");

	await session.prompt("结果路径在哪？");
	expect(routeHintsIn(session.messages)).toHaveLength(1);

	expect(probe.sections).toHaveLength(3);
	expect(probe.sections[0]).toBeTruthy();
	expect(probe.sections[1]).toBe(probe.sections[0]);
	expect(probe.sections[2]).toBe(probe.sections[0]);
	expect(probe.skills[1]).toBe(probe.skills[0]);
	expect(probe.skills[2]).toBe(probe.skills[0]);
	expect(probe.contextHintCounts.every((count) => count <= 1)).toBe(true);
	expect(probe.contextAnswerDeltas[0]).toBeUndefined();
	expect(probe.contextAnswerDeltas[1]).toContain("Answer mode: academic");
	expect(probe.contextAnswerDeltas[2]).toBeUndefined();
});

it("does not re-broadcast unlocked domain on repeated turns and keeps at most 1 latest hint in context", async () => {
	const probe = makeDedupProbeExtension();
	const { session, faux } = await setup([probe.extension], false);
	faux.setResponses([fauxAssistantMessage("t1"), fauxAssistantMessage("t2"), fauxAssistantMessage("t3")]);

	await session.prompt("帮我做单细胞聚类分析");
	expect(routeHintsIn(session.messages)).toHaveLength(1);

	await session.prompt("单细胞聚类参数怎么选？");
	expect(routeHintsIn(session.messages)).toHaveLength(1);

	await session.prompt("帮我重绘火山图并美化排版和字体");
	expect(probe.contextHintCounts.every((count) => count <= 1)).toBe(true);
	expect(probe.latestHintContents.at(-1)).toContain("figures-presentation");
	expect(probe.latestHintContents.at(-1)).not.toContain("single-cell-omics");
});

it("stripOlderRouteHints leaves <= 1 hint untouched and strips older hints when >= 2 exist", () => {
	const single = [
		{ role: "user", content: "q1" },
		{ role: "custom", customType: HINT_MESSAGE, content: "h1" },
	];
	expect(stripOlderRouteHints(single)).toBeUndefined();

	const multiple = [
		{ role: "user", content: "q1" },
		{ role: "custom", customType: HINT_MESSAGE, content: "h1" },
		{ role: "assistant", content: "a1" },
		{ role: "user", content: "q2" },
		{ role: "custom", customType: HINT_MESSAGE, content: "h2" },
		{ role: "user", content: "q3" },
		{ role: "custom", customType: HINT_MESSAGE, content: "h3" },
	];
	const stripped = stripOlderRouteHints(multiple);
	expect(stripped?.messages.filter((m) => m.customType === HINT_MESSAGE)).toEqual([
		{ role: "custom", customType: HINT_MESSAGE, content: "h3" },
	]);
});

it("suppresses idle MCP broadcast on ordinary Q&A and already-unlocked domains", () => {
	const entries = [
		makeMcpEntry("playwright_chrome", "external-apps"),
		makeMcpEntry("magpie", "external-apps"),
		makeMcpEntry("string_mcp", "bio-databases"),
		makeMcpEntry("chembl-mcp", "chem-protein-drug"),
		makeMcpEntry("biomcp", "bio-databases"),
	];

	expect(
		mcpHintLine(entries, ["single-cell-omics"], undefined, {
			prompt: "解释一下单细胞聚类原理",
			newlyUnlockedDomains: ["single-cell-omics"],
		}),
	).toBeUndefined();

	expect(
		mcpHintLine(entries, ["bio-databases"], undefined, {
			prompt: "这个基因的表达量高吗？",
			newlyUnlockedDomains: [],
		}),
	).toBeUndefined();

	// No unconditional domain-level MCP broadcast without explicit MCP mention or external-app action
	expect(
		mcpHintLine(entries, ["bio-databases"], undefined, {
			prompt: "查询 TP53 的蛋白互作网络",
			newlyUnlockedDomains: ["bio-databases"],
		}),
	).toBeUndefined();

	const bioHint = mcpHintLine(entries, ["bio-databases"], undefined, {
		prompt: "用 biomcp 查询 TP53 的蛋白互作网络",
		newlyUnlockedDomains: ["bio-databases"],
	});
	expect(bioHint).toContain("biomcp");
	expect(bioHint).not.toContain("playwright_chrome");

	const explicitHint = mcpHintLine(entries, ["external-apps"], undefined, {
		prompt: "用 playwright_chrome 打开网页截图",
		newlyUnlockedDomains: [],
	});
	expect(explicitHint).toContain("playwright_chrome");
});
