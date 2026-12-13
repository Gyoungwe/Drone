import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@drone/shared";
import { ROUTE_HINT_CUSTOM_TYPE } from "@drone/shared";
import { expect, it, onTestFinished } from "vitest";
import { createNshRouter } from "../router";
import type {
	NshHostContext,
	SessionAcceptanceTelemetry,
	SessionTelemetrySummary,
	TelemetryExportResult,
} from "../types";
import {
	classifyToolSource,
	createSessionTelemetryCollector,
	evaluateRoutingVerdict,
	extractSkillSlugFromPath,
	type SessionTelemetryCollector,
} from "./session-telemetry";
import {
	emptySessionTelemetry,
	readSessionTelemetry,
	sanitizeSessionId,
	telemetryDirPath,
	telemetryFilePath,
	writeSessionTelemetry,
} from "./session-telemetry-store";

async function setupHarness() {
	const dir = await mkdtemp(join(tmpdir(), "drone-telemetry-"));
	const agentDir = join(dir, "agent");
	await mkdir(agentDir, { recursive: true });
	const collector = createSessionTelemetryCollector(agentDir);
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: dir,
		workspaceRoots: new Set([dir]),
		emitEvent: () => undefined,
		telemetry: collector,
	};
	const router = createNshRouter(ctx);
	onTestFinished(async () => {
		collector.dispose();
		await rm(dir, { recursive: true, force: true });
	});
	return { dir, agentDir, collector, ctx, router };
}

function routeHintEvent(
	domains: string[],
	opts: {
		source?: "rule" | "jev" | "named";
		engine?: "laya-local" | "hosted-jev";
		confidence?: number;
		latencyMs?: number;
		fallbackToRules?: boolean;
		action?: string;
	} = {},
): SessionEvent {
	return {
		type: "message_end",
		message: {
			role: "custom",
			customType: ROUTE_HINT_CUSTOM_TYPE,
			content: "Route hint text",
			timestamp: Date.now(),
			details: {
				v: 1,
				domains,
				source: opts.source ?? "jev",
				...(opts.engine ? { engine: opts.engine } : {}),
				confidence: opts.confidence ?? 0.9,
				named: [],
				...(opts.latencyMs !== undefined ? { latencyMs: opts.latencyMs } : {}),
				...(opts.fallbackToRules ? { fallbackToRules: true } : {}),
				...(opts.action ? { action: opts.action } : {}),
			},
		},
	} as unknown as SessionEvent;
}

function emitTool(
	collector: SessionTelemetryCollector,
	sid: string,
	id: string,
	name: string,
	opts: { args?: Record<string, unknown>; isError?: boolean; details?: Record<string, unknown> } = {},
) {
	collector.recordEvent(sid, {
		type: "tool_execution_start",
		toolCallId: id,
		toolName: name,
		args: opts.args ?? {},
	} as unknown as SessionEvent);
	collector.recordEvent(sid, {
		type: "tool_execution_end",
		toolCallId: id,
		toolName: name,
		isError: Boolean(opts.isError),
		result: opts.details ? { details: opts.details } : {},
	} as unknown as SessionEvent);
}

function emitTurn1(collector: SessionTelemetryCollector, sid: string) {
	collector.recordSessionMeta(sid, "单细胞转录组 | 分析会话");
	collector.recordEvent(
		sid,
		routeHintEvent(["knowledge"], {
			engine: "laya-local",
			confidence: 0.92,
			latencyMs: 38,
			action: "vault_lookup",
		}),
	);
	collector.recordEvent(sid, {
		type: "context_recall",
		timestamp: Date.now(),
		recall: {
			durableCount: 2,
			observationCount: 1,
			memoryTitles: ["m1"],
			knowledgeCount: 3,
			knowledgeItems: [{ title: "k1", path: "notes/k1.md" }],
		},
	});
	const skillPath = "/Users/alice/.agents/skills/research-vault/SKILL.md";
	emitTool(collector, sid, "tc-read-skill", "read", {
		args: { path: skillPath, secretToken: "DO_NOT_PERSIST_SECRET" },
		details: { path: skillPath },
	});
	emitTool(collector, sid, "tc-know", "research_read_knowledge", { details: { count: 2 } });
	emitTool(collector, sid, "tc-wiki", "research_propose_wiki_update");
	collector.recordAskRequest({
		id: "ask-1",
		sessionId: sid,
		toolCallId: "tc-ask",
		title: "Review proposal",
		questions: [],
		proposal: { proposalHash: "h1" },
	});
	collector.recordAskResolved(sid, "ask-1");
	collector.recordEvent(sid, {
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "USER_PRIVATE_PROMPT_SHOULD_NOT_APPEAR" }],
			usage: { input: 2000, output: 500, cacheRead: 6000, cacheWrite: 200, cost: { total: 0.0425 } },
		},
	} as unknown as SessionEvent);
	collector.recordEvent(sid, { type: "agent_end", messages: [] } as unknown as SessionEvent);
}

function simulateResearchSession(collector: SessionTelemetryCollector, sid: string) {
	emitTurn1(collector, sid);
	collector.recordEvent(
		sid,
		routeHintEvent(["literature"], { source: "rule", confidence: 0.6, fallbackToRules: true }),
	);
	emitTool(collector, sid, "tc-bash", "bash", { args: { command: "echo secret=xyz" }, isError: true });
	emitTool(collector, sid, "tc-mcp", "mcp__bio__fetch");
	collector.recordEvent(sid, {
		type: "entry_appended",
		entry: {
			customType: "drone:capability/loaded/v1",
			data: { v: 1, kind: "skill", name: "nature-figure", source: "bundled", count: 1, status: "done" },
		},
	} as unknown as SessionEvent);
	collector.recordEvent(sid, {
		type: "entry_appended",
		entry: { customType: "memory-write-gate.v1", data: {} },
	} as unknown as SessionEvent);
	collector.recordPermissionRequest({
		id: "perm-1",
		sessionId: sid,
		title: "Run shell script",
		message: "bash",
		kind: "command",
	});
	collector.recordPermissionResolved(sid, "perm-1", false);
	collector.recordEvent(sid, { type: "agent_end", messages: [] } as unknown as SessionEvent);
	collector.recordEvent(
		sid,
		routeHintEvent(["direct-chat"], { engine: "laya-local", confidence: 0.97, latencyMs: 12 }),
	);
	collector.recordEvent(sid, { type: "agent_end", messages: [] } as unknown as SessionEvent);
	collector.recordEvent(sid, routeHintEvent(["bots"], { engine: "laya-local", confidence: 0.8 }));
	emitTool(collector, sid, "tc-ls", "ls");
	collector.recordEvent(sid, { type: "agent_end", messages: [] } as unknown as SessionEvent);
	collector.recordProposalOutcome(sid, "memory", "adopted");
	collector.recordProposalOutcome(sid, "knowledge", "dismissed");
}

it("collects all 7 telemetry dimensions across a multi-turn research session without leaking secrets", async () => {
	const { agentDir, collector, router } = await setupHarness();
	const sid = "sess-research-001";
	simulateResearchSession(collector, sid);
	const detail = (await router.invoke("telemetry.getSession", [
		{ sessionId: sid },
	])) as SessionAcceptanceTelemetry;
	expect(detail.routing).toMatchObject({
		totalTurns: 4,
		evaluatedTurns: 3,
		hits: 2,
		misses: 1,
		unverified: 1,
		accuracy: 0.6667,
		fallbackCount: 1,
	});
	expect(detail.routing.turns.map((t) => t.matchVerdict)).toEqual(["hit", "miss", "hit", "unverified"]);
	expect(detail.routing.turns[0]).toMatchObject({
		engine: "laya-local",
		latencyMs: 38,
		predictedAction: "vault_lookup",
	});
	expect(detail.routing.turns[1]).toMatchObject({ engine: "rules", fallbackToRules: true });
	expect(detail.tools).toMatchObject({ totalCalls: 6, succeededCalls: 5, failedCalls: 1 });
	expect(detail.tools.byTool.find((t) => t.name === "bash")).toMatchObject({
		source: "builtin",
		calls: 1,
		failures: 1,
	});
	expect(detail.tools.byTool.find((t) => t.name === "mcp__bio__fetch")).toMatchObject({
		source: "mcp",
		calls: 1,
	});
	expect(detail.skills).toMatchObject({ totalReads: 2, uniqueCount: 2 });
	expect(detail.memory).toMatchObject({
		recallTriggers: 1,
		recalledItems: 3,
		proposalTriggers: 1,
		adoptedCount: 1,
		dismissedCount: 0,
	});
	expect(detail.knowledge).toMatchObject({
		recallTriggers: 2,
		recalledNotes: 5,
		wikiProposalTriggers: 1,
		adoptedCount: 0,
		dismissedCount: 1,
	});
	expect(detail.confirmations).toMatchObject({
		totalPrompts: 2,
		approvedCount: 1,
		rejectedCount: 1,
		byKind: { ask_user: 0, permission: 0, script_approval: 1, plan_freeze: 0, proposal_review: 1, other: 0 },
	});
	expect(detail.usage).toMatchObject({
		requests: 1,
		inputTokens: 2000,
		outputTokens: 500,
		cacheReadTokens: 6000,
		totalTokens: 8700,
		cacheHitRate: 0.75,
		costUsd: 0.0425,
	});
	const rawJson = await readFile(telemetryFilePath(agentDir, sid), "utf8");
	expect(rawJson).not.toMatch(/DO_NOT_PERSIST_SECRET|USER_PRIVATE_PROMPT_SHOULD_NOT_APPEAR|secret=xyz/);
	if (process.platform !== "win32")
		expect((await stat(telemetryFilePath(agentDir, sid))).mode & 0o777).toBe(0o600);
});

it("supports manual routing annotation, preserves it across flushes, and exports markdown/json summaries", async () => {
	const { collector, router } = await setupHarness();
	const sid = "sess-annotate-002";
	simulateResearchSession(collector, sid);

	const annotated = (await router.invoke("telemetry.annotateRoutingTurn", [
		{ sessionId: sid, turnIndex: 2, verdict: "hit", note: "User switched topic mid-turn" },
	])) as SessionAcceptanceTelemetry;
	expect(annotated.routing).toMatchObject({ hits: 3, misses: 0, evaluatedTurns: 3, accuracy: 1 });
	expect(annotated.routing.turns[1]).toMatchObject({
		manualVerdict: "hit",
		manualNote: "User switched topic mid-turn",
	});

	collector.recordProposalOutcome(sid, "knowledge", "adopted");
	const reloaded = (await router.invoke("telemetry.getSession", [
		{ sessionId: sid },
	])) as SessionAcceptanceTelemetry;
	expect(reloaded.routing.accuracy).toBe(1);
	expect(reloaded.knowledge.adoptedCount).toBe(1);

	const list = (await router.invoke("telemetry.listSessions", [{ limit: 10 }])) as SessionTelemetrySummary[];
	expect(list).toHaveLength(1);
	expect(list[0]).toMatchObject({ sessionId: sid, routingAccuracy: 1, totalToolCalls: 6, skillReads: 2 });

	const md = (await router.invoke("telemetry.exportSummary", [
		{ format: "markdown" },
	])) as TelemetryExportResult;
	expect(md.format).toBe("markdown");
	expect(md.content).toContain("| Session | Title | Laya Accuracy |");
	expect(md.content).toContain("单细胞转录组 \\| 分析会话");
	expect(md.content).toContain("100.0% (3/3)");

	const js = (await router.invoke("telemetry.exportSummary", [
		{ sessionIds: [sid], format: "json" },
	])) as TelemetryExportResult;
	expect(js.format).toBe("json");
	expect(JSON.parse(js.content).sessions).toHaveLength(1);
});

it("extracts skill slugs on POSIX & Windows paths and evaluates routing verdicts deterministically", () => {
	expect(extractSkillSlugFromPath("/Users/dev/.agents/skills/nature-writing/SKILL.md")).toBe(
		"nature-writing",
	);
	expect(extractSkillSlugFromPath("C:\\Users\\dev\\skills\\bio_stats-1\\SKILL.md")).toBe("bio_stats-1");
	expect(extractSkillSlugFromPath("/Users/dev/notes/README.md")).toBeUndefined();
	expect(classifyToolSource("read")).toBe("builtin");
	expect(classifyToolSource("mcp__zotero__search")).toBe("mcp");
	expect(classifyToolSource("research_read_knowledge")).toBe("extension");
	expect(evaluateRoutingVerdict(["compute"], ["bash"], [])).toBe("hit");
	expect(evaluateRoutingVerdict(["direct_chat"], ["research_zotero_search"], [])).toBe("miss");
	expect(evaluateRoutingVerdict(["literature"], ["read", "grep"], [])).toBe("unverified");
});

it("prunes oldest session files by updatedAt when exceeding maxSessions", async () => {
	const { agentDir } = await setupHarness();
	for (let i = 1; i <= 5; i += 1) {
		writeSessionTelemetry(
			agentDir,
			emptySessionTelemetry(`s-${i}`, `S${i}`, `2026-12-0${i}T00:00:00.000Z`),
			3,
		);
	}
	expect(readSessionTelemetry(agentDir, "s-1")).toBeNull();
	expect(readSessionTelemetry(agentDir, "s-2")).toBeNull();
	expect(readSessionTelemetry(agentDir, "s-3")?.sessionId).toBe("s-3");
	expect(readSessionTelemetry(agentDir, "s-5")?.sessionId).toBe("s-5");
});

it("rejects invalid sessionIds, path traversal, and prototype pollution keys", async () => {
	const { router } = await setupHarness();
	for (const bad of [
		"",
		".",
		"..",
		"../escape",
		"a/b",
		"a\\b",
		"__proto__",
		"constructor",
		"prototype",
		"x".repeat(121),
	]) {
		expect(sanitizeSessionId(bad)).toBeUndefined();
		await expect(router.invoke("telemetry.getSession", [{ sessionId: bad }])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}
	for (const [method, arg] of [
		["telemetry.annotateRoutingTurn", { sessionId: "ok-1", turnIndex: 0, verdict: "hit" }],
		["telemetry.annotateRoutingTurn", { sessionId: "ok-1", turnIndex: 1, verdict: "invalid" }],
		["telemetry.exportSummary", { format: "xml" }],
	] as const) {
		await expect(router.invoke(method, [arg])).rejects.toMatchObject({ code: "INVALID_ARGS" });
	}
});

it("refuses symlinked telemetry files, blocks prototype pollution from malformed JSON, and never throws in collector", async () => {
	const { dir, agentDir, collector } = await setupHarness();
	const outside = join(dir, "outside.json");
	await writeFile(outside, '{"version":1,"sessionId":"link-s"}', "utf8");
	const storeDir = telemetryDirPath(agentDir);
	await mkdir(storeDir, { recursive: true });
	await symlink(outside, join(storeDir, "link-s.json"));

	expect(() => readSessionTelemetry(agentDir, "link-s")).toThrow(/symlink/i);
	expect(() => writeSessionTelemetry(agentDir, emptySessionTelemetry("link-s"))).toThrow(/symlink/i);
	expect(() => {
		collector.recordSessionMeta("link-s", "Should Not Crash");
		collector.flush("link-s");
	}).not.toThrow();

	const evilPath = telemetryFilePath(agentDir, "evil-proto");
	await writeFile(
		evilPath,
		'{"version":1,"sessionId":"evil-proto","confirmations":{"totalPrompts":1,"byKind":{"__proto__":{"polluted":true},"ask_user":1}}}',
		"utf8",
	);
	const parsed = readSessionTelemetry(agentDir, "evil-proto");
	expect(parsed?.confirmations.byKind.ask_user).toBe(1);
	expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
});

it.runIf(process.platform !== "win32")(
	"rejects FIFO named pipes without blocking via O_NONBLOCK",
	async () => {
		const { agentDir } = await setupHarness();
		const storeDir = telemetryDirPath(agentDir);
		await mkdir(storeDir, { recursive: true });
		const fifoPath = join(storeDir, "fifo-sess.json");
		execFileSync("mkfifo", [fifoPath]);
		expect(fs.lstatSync(fifoPath).isFIFO()).toBe(true);
		expect(() => readSessionTelemetry(agentDir, "fifo-sess")).toThrow(/regular/i);
	},
);
