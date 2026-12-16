import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMessage } from "@drone/shared";
import { afterEach, expect, it } from "vitest";
import { mapSessionMessages } from "./conversation-trace";
import { reconcilePersistedHandoffs } from "./handoff-reconcile";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-handoff-reconcile-"));
	tempDirs.push(dir);
	return dir;
}

function writePiBotsStore(
	agentDir: string,
	runs: Record<string, Record<string, unknown>>,
	handoffs?: Record<string, Record<string, unknown>>,
): void {
	const dataDir = join(agentDir, "pi-bots");
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(join(dataDir, "runs.json"), JSON.stringify({ v: 1, runs }, null, 2));
	if (!handoffs) return;
	const handoffsDir = join(dataDir, "handoffs");
	mkdirSync(handoffsDir, { recursive: true });
	for (const [id, record] of Object.entries(handoffs)) {
		const safeId = id.replaceAll(/[^a-zA-Z0-9_-]/gu, "_");
		writeFileSync(join(handoffsDir, `${safeId}.json`), JSON.stringify(record, null, 2));
	}
}

function makeRunningSubagentMessages(childSessionId: string): SessionMessage[] {
	return [
		{
			role: "subagent",
			timestamp: 1000,
			runs: [
				{
					agent: "review",
					botName: "review",
					childSessionId,
					status: "running",
					task: "只读核查仓库状态",
					summary: "",
					revision: 1,
				},
			],
		},
	];
}

it("reconciles running subagent snapshot with settled pi-bots RunRecord and HandoffRecord", () => {
	const agentDir = makeAgentDir();
	writePiBotsStore(
		agentDir,
		{
			"run-old": { v: 1, runId: "run-old", sessionId: "child-1", state: "running", revision: 1 },
			"run-settled": {
				v: 1,
				runId: "run-settled",
				sessionId: "child-1",
				state: "finished",
				outcome: "succeeded",
				verdict: "pass",
				revision: 3,
				handoffId: "ho-1",
				stepCount: 4,
				startedAt: "2026-12-14T10:00:00.000Z",
				finishedAt: "2026-12-14T10:00:12.500Z",
			},
		},
		{
			"ho-1": {
				v: 2,
				id: "ho-1",
				runId: "run-settled",
				verdict: "pass",
				outcome: "succeeded",
				summary: "只读核查通过\n检查了 /Users/alice/secret/file.ts 并忽略 Bearer secret_tok_999",
				artifacts: [{ path: "report.md" }, { path: "diff.patch" }],
				checksRun: [
					{ name: "lint", status: "passed" },
					{ name: "typecheck", status: "failed" },
					{ name: "unit", status: "passed" },
				],
			},
		},
	);

	const handoff = mapSessionMessages(makeRunningSubagentMessages("child-1"), agentDir)[0]?.subagentHandoff;
	expect(handoff).toMatchObject({
		childSessionId: "child-1",
		botId: "review",
		roleName: "审稿助手",
		title: "审稿助手",
		task: "只读核查仓库状态",
		status: "completed",
		verdict: "pass",
		revision: 3,
		readOnly: true,
		artifactCount: 2,
		checkCount: 3,
		failedChecks: 1,
		stepCount: 4,
		durationMs: 12500,
	});
	expect(handoff?.summary).toContain("只读核查通过");
	expect(handoff?.summary).not.toContain("\n");
	expect(handoff?.summary).not.toContain("secret_tok_999");
	expect(handoff?.summary).not.toContain("/Users/alice");
});

function makeRun(
	runId: string,
	sessionId: string,
	state: string,
	outcome: string,
	extra?: Record<string, unknown>,
): Record<string, unknown> {
	return { v: 1, runId, sessionId, state, outcome, revision: 2, ...extra };
}

it("maps failed, stopped_without_report, cancelled, and needs_input states accurately", () => {
	const agentDir = makeAgentDir();
	writePiBotsStore(
		agentDir,
		{
			"r-failed": makeRun("r-failed", "c-fail", "finished", "failed", { summary: "测试失败" }),
			"r-noreport": makeRun("r-noreport", "c-no", "finished", "stopped_without_report", {
				summary: "未提交回执",
			}),
			"r-cancelled": makeRun("r-cancelled", "c-can", "cancelled", "cancelled", { summary: "已取消" }),
			"r-blocked": makeRun("r-blocked", "c-blk", "needs_input", "blocked", { handoffId: "ho-blk" }),
		},
		{
			"ho-blk": {
				v: 2,
				id: "ho-blk",
				runId: "r-blocked",
				verdict: "blocked",
				outcome: "blocked",
				summary: "",
				blockingReason: "需要用户确认目标分支",
			},
		},
	);

	const rows = mapSessionMessages(
		[
			{
				role: "subagent",
				timestamp: 2000,
				runs: [
					{ agent: "review", childSessionId: "c-fail", status: "running", task: "t1" },
					{ agent: "review", childSessionId: "c-no", status: "running", task: "t2" },
					{ agent: "review", childSessionId: "c-can", status: "running", task: "t3" },
					{ agent: "review", childSessionId: "c-blk", status: "running", task: "t4" },
				],
			},
		],
		agentDir,
	);
	const byId = new Map(rows.map((row) => [row.subagentHandoff?.childSessionId, row.subagentHandoff]));
	expect(byId.get("c-fail")).toMatchObject({ status: "failed", summary: "测试失败", readOnly: true });
	expect(byId.get("c-no")).toMatchObject({ status: "failed", summary: "未提交回执", readOnly: true });
	expect(byId.get("c-can")).toMatchObject({ status: "failed", summary: "已取消", readOnly: true });
	expect(byId.get("c-blk")).toMatchObject({
		status: "blocked",
		verdict: "blocked",
		summary: "需要用户确认目标分支",
		readOnly: true,
	});
});

it("degrades safely without throwing when pi-bots dir is missing or contains corrupt JSON", () => {
	const missingDir = join(makeAgentDir(), "does-not-exist");
	expect(
		mapSessionMessages(makeRunningSubagentMessages("c-miss"), missingDir)[0]?.subagentHandoff,
	).toMatchObject({
		childSessionId: "c-miss",
		status: "running",
		summary: "",
	});

	const corruptDir = makeAgentDir();
	mkdirSync(join(corruptDir, "pi-bots", "handoffs"), { recursive: true });
	writeFileSync(join(corruptDir, "pi-bots", "runs.json"), "{not-valid-json");
	expect(
		mapSessionMessages(makeRunningSubagentMessages("c-bad"), corruptDir)[0]?.subagentHandoff,
	).toMatchObject({
		childSessionId: "c-bad",
		status: "running",
		summary: "",
	});

	writePiBotsStore(corruptDir, {
		"r-bad-ho": {
			v: 1,
			runId: "r-bad-ho",
			sessionId: "c-bad-ho",
			state: "finished",
			outcome: "succeeded",
			revision: 2,
			handoffId: "ho-bad",
			summary: "兜底摘要",
		},
	});
	writeFileSync(join(corruptDir, "pi-bots", "handoffs", "ho-bad.json"), "corrupted{");
	expect(
		mapSessionMessages(makeRunningSubagentMessages("c-bad-ho"), corruptDir)[0]?.subagentHandoff,
	).toMatchObject({
		childSessionId: "c-bad-ho",
		status: "completed",
		summary: "兜底摘要",
		readOnly: true,
	});
});

it("returns unchanged rows when agentDir is omitted or no subagentHandoff needs reconciliation", () => {
	expect(mapSessionMessages(makeRunningSubagentMessages("c-nodir"))[0]?.subagentHandoff).toMatchObject({
		childSessionId: "c-nodir",
		status: "running",
		summary: "",
	});

	const plainMessages: SessionMessage[] = [
		{ role: "user", text: "你好", thinking: "", tools: [], images: [], timestamp: 1 },
		{ role: "assistant", text: "收到", thinking: "", tools: [], images: [], timestamp: 2 },
	];
	const plainRows = mapSessionMessages(plainMessages, join(tmpdir(), "nonexistent-dir-should-not-be-read"));
	expect(plainRows).toHaveLength(2);

	const settledRows = mapSessionMessages([
		{
			role: "subagent",
			timestamp: 3,
			runs: [
				{ agent: "review", childSessionId: "c-done", status: "done", summary: "已完成核查", verdict: "pass" },
			],
		},
	]);
	const before = structuredClone(settledRows);
	reconcilePersistedHandoffs(settledRows, join(tmpdir(), "nonexistent-dir-should-not-be-read"));
	expect(settledRows).toEqual(before);
});

it("emits explicit structured diagnostic when runs.json exceeds the 4 MiB bound", () => {
	const agentDir = makeAgentDir();
	const dataDir = join(agentDir, "pi-bots");
	mkdirSync(dataDir, { recursive: true });
	const oversized = Buffer.alloc(4 * 1024 * 1024 + 256, " ");
	writeFileSync(join(dataDir, "runs.json"), oversized);

	const rows = mapSessionMessages(makeRunningSubagentMessages("c-big"));
	const result = reconcilePersistedHandoffs(rows, agentDir);
	expect(result.reconciledCount).toBe(0);
	expect(result.diagnostics).toHaveLength(1);
	expect(result.diagnostics[0]).toMatchObject({
		code: "index_too_large",
		filePath: join(dataDir, "runs.json"),
		sizeBytes: 4 * 1024 * 1024 + 256,
		maxBytes: 4 * 1024 * 1024,
		excessBytes: 256,
	});
	expect(result.diagnostics[0]?.recommendation).toContain("Archive or prune");
});

it("emits read_failed diagnostic on corrupt runs.json and reconciles stalledSince running records", () => {
	const corruptDir = makeAgentDir();
	mkdirSync(join(corruptDir, "pi-bots"), { recursive: true });
	writeFileSync(join(corruptDir, "pi-bots", "runs.json"), "{broken");
	const corruptRes = reconcilePersistedHandoffs(
		mapSessionMessages(makeRunningSubagentMessages("c-corrupt")),
		corruptDir,
	);
	expect(corruptRes.reconciledCount).toBe(0);
	expect(corruptRes.diagnostics).toHaveLength(1);
	expect(corruptRes.diagnostics[0]?.code).toBe("read_failed");

	const stalledDir = makeAgentDir();
	writePiBotsStore(stalledDir, {
		"r-stall": {
			v: 1,
			runId: "r-stall",
			sessionId: "c-stall",
			state: "running",
			revision: 1,
			activitySeq: 2,
			stalledSince: "2026-12-16T10:00:00.000Z",
			summary: "Waiting on stalled child",
		},
	});
	const rows = mapSessionMessages(makeRunningSubagentMessages("c-stall"), stalledDir);
	expect(rows[0]?.subagentHandoff).toMatchObject({ status: "blocked", summary: "Waiting on stalled child" });
});
