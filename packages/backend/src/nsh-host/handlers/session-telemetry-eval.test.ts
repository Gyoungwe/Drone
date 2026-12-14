import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@drone/shared";
import { ROUTE_HINT_CUSTOM_TYPE } from "@drone/shared";
import { expect, it, onTestFinished } from "vitest";
import { createNshRouter } from "../router";
import type { NshHostContext, SessionAcceptanceTelemetry } from "../types";
import {
	createSessionTelemetryCollector,
	evaluateRoutingVerdict,
	type SessionTelemetryCollector,
} from "./session-telemetry";
import { sanitizeTurns } from "./session-telemetry-normalize";

function emitTurn(
	collector: SessionTelemetryCollector,
	sid: string,
	details: Record<string, unknown>,
	tools: readonly string[],
) {
	collector.recordEvent(sid, {
		type: "message_end",
		message: {
			role: "custom",
			customType: ROUTE_HINT_CUSTOM_TYPE,
			content: "hint",
			timestamp: Date.now(),
			details: { v: 1, named: [], ...details },
		},
	} as unknown as SessionEvent);
	for (const [idx, toolName] of tools.entries()) {
		const toolCallId = `tc-${idx}-${toolName}`;
		collector.recordEvent(sid, {
			type: "tool_execution_start",
			toolCallId,
			toolName,
			args: {},
		} as unknown as SessionEvent);
		collector.recordEvent(sid, {
			type: "tool_execution_end",
			toolCallId,
			toolName,
			isError: false,
			result: {},
		} as unknown as SessionEvent);
	}
	collector.recordEvent(sid, { type: "agent_end", messages: [] } as unknown as SessionEvent);
}

async function createReplayRouter() {
	const dir = await mkdtemp(join(tmpdir(), "drone-telemetry-eval-"));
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
	return { collector, router };
}

const TURN1_HINT = {
	domains: ["knowledge-base"],
	source: "jev",
	engine: "laya-local",
	confidence: 0.91,
	latencyMs: 42,
	fallbackUsed: false,
	attemptedEngine: "laya-local",
	selectedEngine: "laya-local",
	reason: "model-hit",
};

const TURN3_HINT = {
	domains: ["single-cell-omics"],
	source: "rule",
	confidence: 0.85,
	latencyMs: 17,
	fallbackUsed: true,
	attemptedEngine: "laya-local",
	selectedEngine: "rules",
	reason: "model-unavailable",
};

it("S3-36 aligns 15 canonical domains, marks generic builtin tools as unverified, and excludes bot_roster", () => {
	expect(evaluateRoutingVerdict(["knowledge-base"], ["knowledge_search", "knowledge_status"], [])).toBe(
		"hit",
	);
	expect(
		evaluateRoutingVerdict(["single-cell-omics"], ["bash", "powershell", "write", "edit", "read", "ls"], []),
	).toBe("unverified");
	expect(evaluateRoutingVerdict(["bio-databases"], ["bio_db"], [])).toBe("hit");
	expect(evaluateRoutingVerdict(["writing-review"], ["evidence_freeze_plan", "evidence_capture"], [])).toBe(
		"hit",
	);
	expect(evaluateRoutingVerdict(["literature-web"], ["pubmed_search"], [])).toBe("hit");
	expect(evaluateRoutingVerdict(["bots"], ["bot_roster"], [])).toBe("unverified");
	expect(evaluateRoutingVerdict(["bots"], ["subagent"], [])).toBe("hit");
});

it("S3-36 persists latencyMs, fallbackUsed, attemptedEngine, selectedEngine and reason on disk", async () => {
	const { collector, router } = await createReplayRouter();
	const sid = "sess-s336-replay";
	emitTurn(collector, sid, TURN1_HINT, ["knowledge_search", "knowledge_status"]);
	emitTurn(collector, sid, TURN3_HINT, ["bash", "write"]);
	const detail = (await router.invoke("telemetry.getSession", [
		{ sessionId: sid },
	])) as SessionAcceptanceTelemetry;
	expect(detail.routing.turns[0]).toMatchObject({
		engine: "laya-local",
		latencyMs: 42,
		fallbackToRules: false,
		attemptedEngine: "laya-local",
		selectedEngine: "laya-local",
		reason: "model-hit",
		matchVerdict: "hit",
	});
	expect(detail.routing.turns[1]).toMatchObject({
		engine: "rules",
		latencyMs: 17,
		fallbackToRules: true,
		attemptedEngine: "laya-local",
		selectedEngine: "rules",
		reason: "model-unavailable",
		matchVerdict: "unverified",
	});
});

it("S3-36 sanitizeTurns enforces strict booleans and preserves fallbackUsed compatibility", () => {
	const turns = sanitizeTurns(
		[
			{
				turnIndex: 1,
				engine: "laya-local",
				predictedDomains: ["knowledge-base"],
				fallbackToRules: "false",
				latencyMs: 12.6,
				attemptedEngine: "laya-local",
				selectedEngine: "laya-local",
				reason: "model-hit",
			},
			{
				turnIndex: 2,
				engine: "rules",
				predictedDomains: ["genomics"],
				fallbackUsed: true,
				latencyMs: -5,
			},
		],
		"2026-12-14T00:00:00.000Z",
	);
	expect(turns[0]?.fallbackToRules).toBe(false);
	expect(turns[0]?.latencyMs).toBe(13);
	expect(turns[1]?.fallbackToRules).toBe(true);
	expect(turns[1]?.latencyMs).toBeNull();
});
