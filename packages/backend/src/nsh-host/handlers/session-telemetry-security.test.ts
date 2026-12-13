import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@drone/shared";
import { ROUTE_HINT_CUSTOM_TYPE } from "@drone/shared";
import { expect, it, onTestFinished } from "vitest";
import { ApprovalService } from "../../services/approvals";
import { createNshRouter } from "../router";
import type { NshHostContext, TelemetryExportResult } from "../types";
import { createSessionTelemetryCollector } from "./session-telemetry";
import {
	emptySessionTelemetry,
	listStoredTelemetry,
	readSessionTelemetry,
	recomputeTelemetry,
	sanitizeSessionId,
	telemetryDirPath,
	telemetryFilePath,
	writeSessionTelemetry,
} from "./session-telemetry-store";

async function setupHarness(backend: NshHostContext["backend"] = {}) {
	const dir = await mkdtemp(join(tmpdir(), "drone-telemetry-sec-"));
	const agentDir = join(dir, "agent");
	await mkdir(agentDir, { recursive: true });
	const collector = createSessionTelemetryCollector(agentDir);
	const detach = collector.attach(backend);
	const ctx: NshHostContext = {
		backend,
		agentDir,
		defaultCwd: dir,
		workspaceRoots: new Set([dir]),
		emitEvent: () => undefined,
		telemetry: collector,
	};
	const router = createNshRouter(ctx);
	onTestFinished(async () => {
		detach();
		collector.dispose();
		await rm(dir, { recursive: true, force: true });
	});
	return { dir, agentDir, collector, router };
}

async function tryFileLink(target: string, linkPath: string): Promise<boolean> {
	try {
		await symlink(target, linkPath);
		return true;
	} catch (e) {
		if (process.platform === "win32" && (e as NodeJS.ErrnoException).code === "EPERM") return false;
		throw e;
	}
}

function routeHint(domains: string[], timestamp = Date.now()): SessionEvent {
	return {
		type: "message_end",
		message: {
			role: "custom",
			customType: ROUTE_HINT_CUSTOM_TYPE,
			content: "Route hint",
			timestamp,
			details: { v: 1, domains, source: "jev", engine: "laya-local", confidence: 0.9, named: [] },
		},
	} as unknown as SessionEvent;
}

it("refuses symlinked files & ancestor junctions (win32-safe), hardens malformed JSON, and sanitizes markdown", async () => {
	const { dir, agentDir, collector, router } = await setupHarness();
	const outside = join(dir, "outside.json");
	await writeFile(outside, '{"version":1,"sessionId":"link-s"}', "utf8");
	const storeDir = telemetryDirPath(agentDir);
	await mkdir(storeDir, { recursive: true });
	if (await tryFileLink(outside, join(storeDir, "link-s.json"))) {
		expect(() => readSessionTelemetry(agentDir, "link-s")).toThrow(/symlink/i);
		expect(() => writeSessionTelemetry(agentDir, emptySessionTelemetry("link-s"))).toThrow(/symlink/i);
		expect(() => {
			collector.recordSessionMeta("link-s", "Should Not Crash");
			collector.flush("link-s");
		}).not.toThrow();
	}
	const realParent = join(dir, "real-agent");
	await mkdir(join(realParent, "drone", "session-telemetry"), { recursive: true });
	const linkAgent = join(dir, "link-agent");
	await symlink(realParent, linkAgent, process.platform === "win32" ? "junction" : undefined);
	expect(() => readSessionTelemetry(linkAgent, "any-s")).toThrow(/symlink/i);
	expect(() => writeSessionTelemetry(linkAgent, emptySessionTelemetry("any-s"))).toThrow(/symlink/i);

	await writeFile(
		telemetryFilePath(agentDir, "evil-proto"),
		'{"version":1,"sessionId":"evil-proto","title":123,"updatedAt":null,"routing":{"turns":[null]},"usage":{"inputTokens":"bad","cacheReadTokens":null,"costUsd":"NaN"},"confirmations":{"totalPrompts":1,"byKind":{"__proto__":{"polluted":true},"ask_user":1}}}',
		"utf8",
	);
	const parsed = readSessionTelemetry(agentDir, "evil-proto");
	expect(parsed?.confirmations.byKind.ask_user).toBe(1);
	expect(parsed?.usage.cacheHitRate).toBeNull();
	expect(parsed?.usage.costUsd).toBe(0);
	expect(listStoredTelemetry(agentDir).map((s) => s.sessionId)).toContain("evil-proto");
	expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

	const infRec = recomputeTelemetry({
		...emptySessionTelemetry("inf-1"),
		usage: {
			requests: 1,
			totalTokens: Number.POSITIVE_INFINITY,
			inputTokens: Number.POSITIVE_INFINITY,
			outputTokens: Number.NaN,
			cacheReadTokens: Number.POSITIVE_INFINITY,
			cacheHitRate: Number.NaN,
			costUsd: Number.POSITIVE_INFINITY,
		},
	});
	expect(infRec.usage).toMatchObject({ cacheHitRate: null, costUsd: 0, inputTokens: 0, cacheReadTokens: 0 });

	collector.recordSessionMeta("md-escape", "bad\\|cell\u0000\u2028`code`");
	collector.flush("md-escape");
	const md = (await router.invoke("telemetry.exportSummary", [
		{ sessionIds: ["md-escape", "md-escape"], format: "markdown" },
	])) as TelemetryExportResult;
	expect(md.sessionCount).toBe(1);
	expect(md.content).toContain("bad\\\\\\|cell  \\`code\\`");
});

it("rejects >2MiB JSON DoS, bounds wide tool/skill arrays, and rejects Windows device/trailing-dot IDs", async () => {
	const { agentDir } = await setupHarness();
	await mkdir(telemetryDirPath(agentDir), { recursive: true });
	for (const bad of ["COM0", "LPT1.txt", "C:foo", "sess."]) expect(sanitizeSessionId(bad)).toBeUndefined();
	const hugePath = telemetryFilePath(agentDir, "huge-dos");
	await writeFile(
		hugePath,
		`{"version":1,"sessionId":"huge-dos","title":"${"a".repeat(2 * 1024 * 1024 + 64)}"}`,
		"utf8",
	);
	expect(() => readSessionTelemetry(agentDir, "huge-dos")).toThrow(/size limit/i);
	expect(listStoredTelemetry(agentDir).map((s) => s.sessionId)).not.toContain("huge-dos");

	const wideTools = Array.from({ length: 600 }, (_, i) => ({ name: `tool-${i}`, calls: 1 }));
	const wideSkills = Array.from({ length: 600 }, (_, i) => ({ slug: `skill-${i}`, reads: 1 }));
	await writeFile(
		telemetryFilePath(agentDir, "wide-arrays"),
		JSON.stringify({
			version: 1,
			sessionId: "wide-arrays",
			routing: { turns: [{ turnIndex: 1, actualTools: ["x".repeat(500)] }] },
			tools: { byTool: wideTools },
			skills: { bySkill: wideSkills },
		}),
		"utf8",
	);
	const wide = readSessionTelemetry(agentDir, "wide-arrays");
	expect(wide?.tools.byTool).toHaveLength(500);
	expect(wide?.skills.bySkill).toHaveLength(500);
	expect(wide?.routing.turns[0]?.actualTools[0]).toHaveLength(120);
});

it("wires ops.approveAction deny/allow, memory & knowledge proposal resolution, monotonic turnIndex > 200, and dispose flush", async () => {
	const approvals = new ApprovalService();
	const gate = approvals.createGate();
	gate.bindSession("sess-live-1");
	approvals.register("sess-live-1", gate);
	const { collector, router, agentDir, dir } = await setupHarness({
		approvals,
		knowledgeRead: {
			query: async (kind: string) =>
				kind === "binding"
					? { revision: 1 }
					: {
							items: [
								{
									id: "0194f000-0000-7000-8000-000000000001",
									proposalHash: "hash-1",
									path: "notes/a.md",
									sourceSessionId: "sess-live-1",
								},
							],
						},
			act: async () => ({ path: "notes/a.md" }),
		} as unknown as NshHostContext["backend"]["knowledgeRead"],
		decisionFeedback: {
			listPendingMemoryProposals: () => [
				{
					traceId: "tr-1",
					sessionId: "sess-live-1",
					cwd: "",
					worthMemory: true,
					worthVault: false,
					createdAt: 1,
					suggestedTitle: "T",
					suggestedContent: "C",
				},
			],
			resolveDecisionOutcome: async () => true,
		},
	});
	const p1 = gate.confirm("cmd1", "rm", { kind: "command" });
	const [req1] = approvals.listPending();
	expect(req1).toBeDefined();
	await router.invoke("ops.approveAction", [req1?.id, "deny"]);
	expect(await p1).toBe(false);

	const p2 = gate.confirm("cmd2", "ls", { kind: "command" });
	const [req2] = approvals.listPending();
	expect(req2).toBeDefined();
	await router.invoke("ops.approveAction", [req2?.id, "once"]);
	expect(await p2).toBe(true);

	await router.invoke("memory.resolveProposal", ["tr-1", "dismiss"]);
	await router.invoke("knowledge.resolveProposal", [
		"0194f000-0000-7000-8000-000000000001",
		"accept",
		{ proposalHash: "hash-1", projectCwd: dir },
	]);
	for (let i = 0; i < 202; i += 1) {
		collector.recordEvent("sess-live-1", routeHint(["direct-chat"], i === 0 ? 1e20 : Date.now()));
		collector.recordEvent("sess-live-1", { type: "agent_end", messages: [] } as unknown as SessionEvent);
	}
	collector.recordEvent("sess-live-1", routeHint(["knowledge"]));
	await router.invoke("telemetry.annotateRoutingTurn", [
		{ sessionId: "sess-live-1", turnIndex: 202, verdict: "miss", note: "checked" },
	]);
	collector.dispose();
	const finalRec = readSessionTelemetry(agentDir, "sess-live-1");
	expect(finalRec?.confirmations).toMatchObject({ totalPrompts: 2, approvedCount: 1, rejectedCount: 1 });
	expect(finalRec?.memory.dismissedCount).toBe(1);
	expect(finalRec?.knowledge.adoptedCount).toBe(1);
	expect(finalRec?.routing.turns.at(-1)?.turnIndex).toBe(203);
	expect(finalRec?.routing.turns.find((t) => t.turnIndex === 202)).toMatchObject({
		manualVerdict: "miss",
		manualNote: "checked",
	});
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
