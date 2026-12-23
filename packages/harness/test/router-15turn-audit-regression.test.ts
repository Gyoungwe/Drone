/**
 * Item #593 T-R1 deterministic regression suite:
 * Replays the verbatim 15-turn real bioinformatics session + pure-chat control + 2 child wakeup callbacks
 * sequentially on a single Pi session branch and enforces:
 * - >= 93% accuracy on the 15 real turns (target 15/15)
 * - 9/9 zero false-positive domain/bot/MCP noise on no-route turns
 * - 2/2 zero router entry / zero carry pollution on `messageType: "custom"` system callbacks
 */
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { matchIntentGate, stripNegatedClauses } from "@gyoungwe/drone-contracts";
import { expect, it } from "vitest";
import { HINT_MESSAGE } from "../src/index.ts";
import {
	botDispatchSuggestion,
	domainToBotRoute,
	explicitReviewDispatchSuggestion,
	isExplicitReviewRequest,
} from "../src/router/bot-dispatch.ts";
import { classifyEntry } from "../src/router/classify.ts";
import { createCapabilityEntry } from "../src/router/entries.ts";
import { mcpConfigEntries } from "../src/router/mcp-config-entries.ts";
import { previousUserIntent } from "../src/router/recall-telemetry.ts";
import { mcpHintLine } from "../src/router/render.ts";
import { carryDomains, stripCapabilityInstructions } from "../src/router/route-carry.ts";
import { setup, writeSkill } from "./sdk-session.ts";

interface FixtureTurn {
	turn: number;
	kind?: string;
	messageType: "user" | "custom";
	customType?: string;
	prompt: string;
	expected: {
		domainsOneOf?: string[][];
		mustIncludeDomains?: string[];
		mustIncludeNamedSkills?: string[];
		forbiddenDomains?: string[];
		suggestedBot?: string | null;
		suggestedBotOneOf?: Array<string | null>;
		forbiddenBotSuggestions?: string[];
		allowMcpHint?: boolean;
		intentGateCategory?: string;
	};
}

interface AuditFixture {
	fixtureId: string;
	targetMinAccuracy: number;
	indexedSkills: Array<{ name: string; domain: string; description: string }>;
	indexedMcps: Array<{ name: string; domain: string; readiness: string; tools?: string[] }>;
	turns: FixtureTurn[];
}

const FIXTURE_PATH = join(import.meta.dirname, "fixtures", "session-15turn-routing-audit.json");
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as AuditFixture;

function extractSuggestedBot(content: string): string | null {
	const m = content.match(/delegating to the ([a-z-]+) bot with playbook ([a-z-]+)/i);
	return m ? `${m[1]}/${m[2]}` : null;
}

function hasMcpNoise(content: string): boolean {
	return /(?:已注册可用 MCP|连接中 MCP|已配置等待注册 MCP)/.test(content);
}

function domainsMatchOneOf(actual: readonly string[], allowed: readonly string[][]): boolean {
	return allowed.some(
		(candidate) => candidate.length === actual.length && candidate.every((d, i) => d === actual[i]),
	);
}

function routeHints(session: Awaited<ReturnType<typeof setup>>["session"]) {
	return session.messages.filter((m) => m.role === "custom" && m.customType === HINT_MESSAGE);
}

function evaluateUserTurn(
	t: FixtureTurn,
	actualDomains: readonly string[],
	actualNamed: readonly string[],
	actualBot: string | null,
	actualMcp: boolean,
): boolean {
	const exp = t.expected;
	if (exp.domainsOneOf && !domainsMatchOneOf(actualDomains, exp.domainsOneOf)) return false;
	if (exp.mustIncludeDomains?.some((d) => !actualDomains.includes(d))) return false;
	if (exp.mustIncludeNamedSkills?.some((s) => !actualNamed.includes(s))) return false;
	if (exp.forbiddenDomains?.some((d) => actualDomains.includes(d))) return false;
	if (exp.suggestedBot !== undefined && actualBot !== exp.suggestedBot) return false;
	if (exp.suggestedBotOneOf && !exp.suggestedBotOneOf.includes(actualBot)) return false;
	if (exp.forbiddenBotSuggestions?.includes(actualBot ?? "")) return false;
	if (exp.allowMcpHint === false && actualMcp) return false;
	return true;
}

async function replayCustomTurn(
	session: Awaited<ReturnType<typeof setup>>["session"],
	t: FixtureTurn,
): Promise<void> {
	const prevHintCount = routeHints(session).length;
	const prevIntentBefore = previousUserIntent(session.sessionManager.getBranch());
	const prevCarryBefore = carryDomains(session.sessionManager.getBranch());
	await session.sendCustomMessage(
		{
			customType: t.customType ?? "drone:child-wakeup/v1",
			content: t.prompt,
			display: false,
			details: {
				v: 1,
				key: `turn-${t.turn}`,
				kind: t.kind === "system_callback_batch" ? "batch" : "single",
			},
		},
		{ triggerTurn: true, deliverAs: "followUp" },
	);
	expect(routeHints(session).length > prevHintCount, `T${t.turn} must not emit hint`).toBe(false);
	expect(previousUserIntent(session.sessionManager.getBranch()), `T${t.turn} intent`).toBe(prevIntentBefore);
	expect(carryDomains(session.sessionManager.getBranch()), `T${t.turn} carry`).toEqual(prevCarryBefore);
}

async function replayUserTurn(
	session: Awaited<ReturnType<typeof setup>>["session"],
	t: FixtureTurn,
): Promise<boolean> {
	const prevHintCount = routeHints(session).length;
	await session.prompt(t.prompt);
	const hintsAfter = routeHints(session);
	const latestHint = hintsAfter.length > prevHintCount ? hintsAfter.at(-1) : undefined;
	const details =
		latestHint && "details" in latestHint
			? (latestHint.details as { domains?: string[]; named?: string[] } | undefined)
			: undefined;
	const content =
		latestHint && "content" in latestHint && typeof latestHint.content === "string" ? latestHint.content : "";
	const actualDomains = details?.domains ?? [];
	const actualNamed = details?.named ?? [];
	const actualBot = extractSuggestedBot(content);
	const actualMcp = hasMcpNoise(content);
	if (t.expected.intentGateCategory) {
		expect(matchIntentGate(t.prompt)?.category, `T${t.turn} Intent Gate`).toBe(t.expected.intentGateCategory);
	}
	const turnOk = evaluateUserTurn(t, actualDomains, actualNamed, actualBot, actualMcp);
	expect(
		turnOk,
		`T${t.turn} ("${t.prompt}") failed: domains=${JSON.stringify(actualDomains)}, bot=${actualBot}, mcp=${actualMcp}`,
	).toBe(true);
	return turnOk;
}

it("Item #593 T-R1: achieves 15/15 on verbatim turns, 9/9 zero-noise no-route, and 2/2 custom callback isolation", async () => {
	const { session, faux, agentDir } = await setup();
	for (const skill of fixture.indexedSkills) {
		await writeSkill(agentDir, skill.name, skill.description, `domain: ${skill.domain}\n`);
	}
	await writeFile(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: Object.fromEntries(
				fixture.indexedMcps.map((m) => [m.name, { command: "uvx", args: [m.name], exposure: "deferred" }]),
			),
		}),
	);
	await session.reload();
	faux.setResponses(fixture.turns.map((t) => fauxAssistantMessage(`ack-turn-${t.turn}`)));

	let passedRealTurns = 0;
	let noRouteTotal = 0;
	let noRoutePassed = 0;
	let customPassed = 0;

	for (const t of fixture.turns) {
		if (t.messageType === "custom") {
			await replayCustomTurn(session, t);
			customPassed += 1;
			continue;
		}
		if (t.expected.intentGateCategory) noRouteTotal += 1;
		const ok = await replayUserTurn(session, t);
		if (t.turn <= 15 && ok) passedRealTurns += 1;
		if (t.expected.intentGateCategory && ok) noRoutePassed += 1;
	}

	expect(passedRealTurns).toBe(15);
	expect(passedRealTurns / 15).toBeGreaterThanOrEqual(0.93);
	expect(noRouteTotal).toBe(9);
	expect(noRoutePassed).toBe(9);
	expect(customPassed).toBe(2);
});

it("classifies galaxy MCP under data-compute, strips negated clauses, and hints MCPs strictly on demand", () => {
	const galaxyEntry = classifyEntry(
		createCapabilityEntry({
			kind: "mcp",
			name: "galaxy",
			description: "UseGalaxy bioinformatics workflow execution platform tools histories datasets 生信计算",
			origin: "mcp.json",
			scope: "user",
			readiness: "configured",
			tools: [],
		}),
		{},
	);
	expect(galaxyEntry.domain).toBe("data-compute");
	expect(stripNegatedClauses("排除湿实验的内容，或者严重缩减")).not.toContain("湿实验");

	const biomcp = classifyEntry(
		createCapabilityEntry({
			kind: "mcp",
			name: "biomcp",
			description: "BioMCP biomedical literature",
			origin: "mcp",
			scope: "user",
			declaredDomain: "bio-databases",
			readiness: "registered",
			tools: ["mcp__biomcp__search"],
		}),
		{},
	);
	const zotero = classifyEntry(
		createCapabilityEntry({
			kind: "mcp",
			name: "zotero",
			description: "Zotero reference library",
			origin: "mcp",
			scope: "user",
			declaredDomain: "knowledge-base",
			readiness: "registered",
			tools: ["mcp__zotero__search"],
		}),
		{},
	);
	expect(
		mcpHintLine([biomcp, zotero], ["bio-databases"], undefined, { prompt: "盘点用了哪些 biomcp" }),
	).toBeUndefined();
	expect(
		mcpHintLine([biomcp, zotero], ["bio-databases"], undefined, { prompt: "用 biomcp 查 TP53 文献" }),
	).toContain("biomcp");
	expect(
		mcpHintLine([biomcp, zotero], ["knowledge-base"], undefined, { prompt: "从 zotero 拉取参考文献" }),
	).toContain("zotero");
	expect(mcpConfigEntries("/nonexistent-dir-for-smoke")).toEqual([]);
});

it("resists ReDoS on adversarial whitespace inputs and blocks meta-audit review bot leaks", () => {
	const t0 = performance.now();
	expect(matchIntentGate(`检查${" ".repeat(5000)}X`)).toBeUndefined();
	expect(matchIntentGate(`md${" ".repeat(5000)}X`)).toBeUndefined();
	expect(isExplicitReviewRequest(`不用${" ".repeat(5000)}X`)).toBe(false);
	expect(stripCapabilityInstructions(`请${" ".repeat(5000)}加载${" ".repeat(5000)}X`).text).toContain("加载");
	expect(performance.now() - t0).toBeLessThan(500);
	expect(matchIntentGate("用 pubmed mcp 检索最新文献")).toBeUndefined();
	expect(explicitReviewDispatchSuggestion("请审查一下今天的路由和领域信息是否准确", true)).toBeUndefined();
	expect(explicitReviewDispatchSuggestion("请独立审查差异表达结果表", true)).toContain("review");
});

it("keeps multiline quote stripping linear on 100KB newline-heavy inputs", () => {
	const s100k = `${" \n".repeat(50_000)}X`;
	const t0 = performance.now();
	expect(domainToBotRoute(["writing-review"], s100k)).toBe("none");
	expect(
		botDispatchSuggestion(["writing-review"], 0.95, { prompt: s100k, canDelegate: true }),
	).toBeUndefined();
	expect(performance.now() - t0).toBeLessThan(500);
	expect(isExplicitReviewRequest("  > 请派 review bot 审查\n谢谢")).toBe(false);
});

it("keeps DRAFTING_NEW_DOC_RE linear on 50KB write-whitespace input", () => {
	const t0 = performance.now();
	expect(domainToBotRoute(["writing-review"], `write${" ".repeat(50_000)}X`)).toBe("none");
	expect(performance.now() - t0).toBeLessThan(500);
});
