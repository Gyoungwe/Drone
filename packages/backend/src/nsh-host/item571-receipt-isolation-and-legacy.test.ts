import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionMessage } from "@drone/shared";
import { afterEach, expect, it } from "vitest";
import { readSessionMessagesFromContent } from "../session/messages";
import { mapSessionMessages } from "./conversation-trace";
import { preloadReceiptScope } from "./receipt-replay";
import { resolveReceiptContext } from "./receipt-store";

const noop = () => undefined;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

interface MockEntry {
	id: string;
	parentId: string | null;
	type: string;
	timestamp: string;
	customType?: string;
	data?: unknown;
	message?: Record<string, unknown>;
}

function createBranchManager(initial: MockEntry[], branchIds?: string[]) {
	const entries = [...initial];
	let seq = entries.length + 1;
	const activeSet = branchIds ? new Set(branchIds) : null;
	return {
		getEntries: () => [...entries],
		getBranch: () => (activeSet ? entries.filter((e) => activeSet.has(e.id)) : [...entries]),
		appendCustomEntry: (customType: string, data: unknown) => {
			const id = `entry-${seq++}`;
			entries.push({
				id,
				parentId: entries.at(-1)?.id ?? null,
				type: "custom",
				customType,
				data,
				timestamp: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
			});
			activeSet?.add(id);
			return id;
		},
	};
}

const PLAN_SCHEMA_SQL = `
	CREATE TABLE plans (plan_id TEXT PRIMARY KEY, project_dir TEXT, title TEXT, status TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
	CREATE TABLE tickets (ticket_id TEXT PRIMARY KEY, plan_id TEXT, kind TEXT, status TEXT, assignee_bot_id TEXT, child_session_id TEXT, blind_visibility TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
	CREATE TABLE swarm_members (member_id TEXT PRIMARY KEY, plan_id TEXT, display_name TEXT, role_summary TEXT, brief TEXT, status TEXT, current_ticket_id TEXT, child_session_id TEXT, ephemeral INTEGER, spawned_at TEXT, updated_at TEXT, payload_json TEXT);
`;
const PLAN_TS = "2026-12-23T00:00:00Z";
const TICKET_ROWS = [
	[
		"t-blind",
		"plan-1",
		"blind_review",
		"running",
		"reviewer-blind",
		"child-blind",
		"isolated",
		PLAN_TS,
		PLAN_TS,
		"{}",
	],
	["t-open", "plan-1", "task", "running", "analyst-open", "child-open", "revealed", PLAN_TS, PLAN_TS, "{}"],
] as const;
const MEMBER_ROWS = [
	[
		"reviewer-blind",
		"plan-1",
		"匿名审稿人",
		"blind",
		"check",
		"working",
		"t-blind",
		"child-blind",
		1,
		PLAN_TS,
		PLAN_TS,
		"{}",
	],
	[
		"analyst-open",
		"plan-1",
		"公开分析员",
		"open",
		"analyze",
		"working",
		"t-open",
		"child-open",
		1,
		PLAN_TS,
		PLAN_TS,
		"{}",
	],
] as const;

function seedBlindReviewDb(agentDir: string, projectDir: string) {
	mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
	const db = new DatabaseSync(join(agentDir, "pi-bots", "plans.sqlite"));
	db.exec(PLAN_SCHEMA_SQL);
	db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?)").run(
		"plan-1",
		projectDir,
		"Study",
		"active",
		PLAN_TS,
		PLAN_TS,
		"{}",
	);
	const insertTicket = db.prepare("INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
	for (const row of TICKET_ROWS) insertTicket.run(...row);
	const insertMember = db.prepare("INSERT INTO swarm_members VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
	for (const row of MEMBER_ROWS) insertMember.run(...row);
	db.close();
}

function seedLegacyStore(agentDir: string, projectDir: string, reportTs: string) {
	mkdirSync(join(agentDir, "pi-bots", "handoffs"), { recursive: true });
	const makeRun = (runId: string, sessionId: string, to: string, handoffId: string) => ({
		v: 1,
		runId,
		rootRunId: runId,
		parentSessionId: "p-legacy",
		sessionId,
		cwd: projectDir,
		from: "main",
		to,
		state: "finished",
		status: "completed",
		outcome: "succeeded",
		revision: 2,
		handoffId,
		startedAt: "2026-12-23T01:55:00.000Z",
		finishedAt: reportTs,
	});
	writeFileSync(
		join(agentDir, "pi-bots", "runs.json"),
		JSON.stringify({
			v: 1,
			runs: {
				"run-cmd": makeRun("run-cmd", "c-cmd", "literature", "ho-cmd"),
				"run-tool": makeRun("run-tool", "c-tool", "analysis", "ho-tool"),
				"run-user-spoof": makeRun("run-user-spoof", "c-spoof", "review", "ho-spoof"),
			},
		}),
		"utf8",
	);
	for (const [id, runId, botId, summary] of [
		["ho-cmd", "run-cmd", "literature", "文献检索完成"],
		["ho-tool", "run-tool", "analysis", "统计校验通过"],
		["ho-spoof", "run-user-spoof", "review", "绝不可被用户文本触发"],
	] as const) {
		writeFileSync(
			join(agentDir, "pi-bots", "handoffs", `${id}.json`),
			JSON.stringify({
				v: 2,
				id,
				runId,
				rootRunId: runId,
				botId,
				verdict: "pass",
				outcome: "succeeded",
				reportSource: "child",
				summary,
				createdAt: reportTs,
			}),
			"utf8",
		);
	}
}

function makeBaseRun(projectDir: string) {
	return {
		v: 1 as const,
		rootRunId: "r-root",
		parentSessionId: "parent-plan",
		state: "finished" as const,
		status: "completed" as const,
		outcome: "succeeded" as const,
		revision: 1,
		from: "main",
		depth: 1,
		round: 1,
		cwd: projectDir,
		task: "task",
		tokenUsage: 10,
		startedAt: "2026-12-23T01:00:00Z",
	};
}

it("enforces /bot fresh session anchoring and blind-review isolation until revealed", async () => {
	const agentDir = makeTempDir("drone-iso-agent-");
	const projectDir = makeTempDir("drone-iso-proj-");
	seedBlindReviewDb(agentDir, projectDir);
	const freshManager = createBranchManager([
		{
			id: "u-only",
			parentId: null,
			type: "message",
			timestamp: "2026-12-23T01:00:00Z",
			message: { role: "user", content: "/bot ask analyst-open test", timestamp: 1000 },
		},
	]);
	const parentReg = {
		session: { sessionId: "parent-plan", sessionManager: freshManager } as never,
		cwd: projectDir,
		unsubscribe: noop,
	};
	const baseRun = makeBaseRun(projectDir);
	const blindRun = {
		...baseRun,
		planId: "plan-1",
		runId: "run-blind",
		sessionId: "child-blind",
		to: "reviewer-blind",
	};
	const openRun = {
		...baseRun,
		planId: "plan-1",
		runId: "run-open",
		sessionId: "child-open",
		to: "analyst-open",
	};
	expect(await resolveReceiptContext(parentReg, blindRun as never, agentDir)).toBeNull();
	expect(await resolveReceiptContext(parentReg, openRun as never, agentDir)).toMatchObject({
		displayName: "公开分析员",
		parentMessageId: "u-only",
	});
	const db = new DatabaseSync(join(agentDir, "pi-bots", "plans.sqlite"));
	db.prepare(
		"UPDATE tickets SET blind_visibility = 'revealed', status = 'done' WHERE ticket_id = 't-blind'",
	).run();
	db.close();
	expect((await resolveReceiptContext(parentReg, blindRun as never, agentDir))?.displayName).toBe(
		"匿名审稿人",
	);
});

it("rejects receipt projection on a forked branch whose anchor lives on another branch", async () => {
	const agentDir = makeTempDir("drone-fork-agent-");
	const projectDir = makeTempDir("drone-fork-proj-");
	const forkedManager = createBranchManager(
		[
			{
				id: "branch-a-anchor",
				parentId: null,
				type: "custom",
				customType: "drone:subbot-dispatch/v1",
				data: { runId: "run-forked", childSessionId: "child-forked" },
				timestamp: "2026-12-23T01:00:00Z",
			},
			{
				id: "branch-b-msg",
				parentId: null,
				type: "message",
				timestamp: "2026-12-23T01:01:00Z",
				message: { role: "assistant", content: [{ type: "text", text: "fork B" }], timestamp: 2000 },
			},
		],
		["branch-b-msg"],
	);
	const forkedReg = {
		session: { sessionId: "parent-plan", sessionManager: forkedManager } as never,
		cwd: projectDir,
		unsubscribe: noop,
	};
	expect(
		await resolveReceiptContext(
			forkedReg,
			{ ...makeBaseRun(projectDir), runId: "run-forked", sessionId: "child-forked", to: "analysis" },
			agentDir,
		),
	).toBeNull();
});

it("replays legacy /bot dispatch-result and subagent toolResult runs without trusting user text", async () => {
	const agentDir = makeTempDir("drone-legacy-agent-");
	const projectDir = makeTempDir("drone-legacy-proj-");
	const reportTs = "2026-12-23T02:00:00.000Z";
	seedLegacyStore(agentDir, projectDir, reportTs);
	const jsonl = [
		JSON.stringify({
			type: "session",
			id: "p-legacy",
			cwd: projectDir,
			timestamp: "2026-12-23T01:50:00.000Z",
		}),
		JSON.stringify({
			id: "u-1",
			parentId: null,
			type: "message",
			timestamp: "2026-12-23T01:55:00.000Z",
			message: { role: "user", content: "Please mention run-user-spoof in plain text", timestamp: 1000 },
		}),
		JSON.stringify({
			id: "cm-1",
			parentId: "u-1",
			type: "custom_message",
			customType: "pi-bots.dispatch-result",
			content: "[literature (run-cmd)] done",
			display: true,
			details: { v: 1, runId: "run-cmd", sessionId: "c-cmd", to: "literature", state: "finished" },
			timestamp: reportTs,
		}),
	].join("\n");
	const raw: SessionMessage[] = [
		...readSessionMessagesFromContent(jsonl),
		{
			role: "assistant",
			text: "派发完成",
			thinking: "",
			tools: [
				{
					id: "tc-1",
					name: "subagent",
					args: "{}",
					output: "ok",
					isError: false,
					details: { results: [{ runId: "run-tool", sessionId: "c-tool" }] },
				},
			],
			images: [],
			timestamp: 1500,
		},
	];
	const scope = await preloadReceiptScope(agentDir, raw, { sessionId: "p-legacy", cwd: projectDir });
	const runIds = mapSessionMessages(raw, agentDir, scope)
		.map((r) => r.subagentHandoff?.receipt?.runId)
		.filter((id): id is string => Boolean(id));
	expect(runIds).toEqual(["run-cmd", "run-tool"]);
	expect(runIds).not.toContain("run-user-spoof");
});
