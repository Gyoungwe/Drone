import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	BotDetail,
	DispatchEvent,
	HandoffRecord,
	SessionMeta,
	BotRunRecord as SharedBotRunRecord,
} from "@drone/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { BotServicePort } from "../../services/bots";
import { buildMobileWebScript } from "../mobile-gateway/mobile-web-script";
import type { BotSquadronMember, ScheduleEntry } from "../types";
import { createBotOps } from "./bots";
import { createSessionHandlers } from "./sessions";

const tempDirs: string[] = [];
afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function makeWorkspacePair(prefix: string) {
	const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	tempDirs.push(root);
	const [agentDir, projA, projB, linkA] = [
		join(root, "agent"),
		join(root, "project-a"),
		join(root, "project-b"),
		join(root, "link-a"),
	];
	await Promise.all([mkdir(agentDir), mkdir(projA), mkdir(projB)]);
	await symlink(projA, linkA);
	return { root, agentDir, projA, projB, linkA };
}

function makeBotRuns(now: number, projA: string, projB: string): SharedBotRunRecord[] {
	return [
		{
			runId: "run-a",
			botId: "analysis",
			botName: "分析助手",
			source: "user",
			parentSessionId: "p-a",
			childSessionId: "c-a",
			projectDir: projA,
			startedAt: now - 10_000,
			endedAt: now - 5_000,
			status: "done",
			task: "Task A",
		},
		{
			runId: "run-b",
			botId: "analysis",
			botName: "分析助手",
			source: "user",
			parentSessionId: "p-b",
			childSessionId: "c-b",
			projectDir: projB,
			startedAt: now - 8_000,
			endedAt: now - 4_000,
			status: "done",
			task: "Task B",
		},
		{
			runId: "run-none",
			botId: "analysis",
			botName: "分析助手",
			source: "user",
			parentSessionId: "p-0",
			childSessionId: "c-0",
			projectDir: null,
			startedAt: now - 6_000,
			status: "running",
			task: "Unscoped",
		},
	];
}

function makeHandoff(id: string, runId: string, projectDir: string, ts: number): HandoffRecord {
	return {
		v: 1,
		handoffId: id,
		runId,
		taskId: null,
		fromBotId: "bee",
		toBotId: "analysis",
		toBotName: "分析助手",
		projectDir,
		task: id,
		createdAt: ts,
		updatedAt: ts,
		brief: { goal: `Goal ${id}` },
		report: { verdict: "pass", summary: `ok ${id}`, submittedAt: ts },
	} as unknown as HandoffRecord;
}

function makeSchedEvent(
	seq: number,
	taskId: string,
	kind: DispatchEvent["kind"],
	project: string,
	at: number,
	reason?: string,
): DispatchEvent {
	return {
		seq,
		at,
		kind,
		taskId,
		botId: "analysis",
		botName: "分析助手",
		source: "schedule",
		triggerId: `analysis.s1@${seq}`,
		goal: "Run QC",
		routineName: "日报",
		project,
		...(reason ? { reason } : {}),
		decision: { score: null, threshold: null },
	};
}

function makeBotFixture(agentDir: string, projA: string, projB: string) {
	const now = Date.now();
	const bot: BotDetail = {
		id: "analysis",
		name: "分析助手",
		description: "Analysis",
		source: "user",
		approval: "approved",
		confirmedBefore: true,
		state: "ready",
		issues: [],
		tools: ["read"],
		enabled: true,
		memoryAccess: { global: "readwrite", project: "readwrite" },
		permission: "ask",
		schedule: [{ name: "日报", task: "Run QC", frequency: "daily", time: "09:00", enabled: true }],
		playbooks: [],
		working: false,
		main: false,
		overridesBuiltin: false,
		digest: "a".repeat(64),
		path: "/tmp/analysis.md",
		prompt: "Analyst",
	};
	const runs = makeBotRuns(now, projA, projB);
	const handoffs = [
		makeHandoff("ho-a", "run-a", projA, now - 50_000),
		...Array.from({ length: 10 }, (_, idx) =>
			makeHandoff(`ho-b-${idx}`, `run-b-${idx}`, projB, now - (idx + 1) * 1_000),
		),
	];
	const events: DispatchEvent[] = [
		makeSchedEvent(1, "sched-task-a", "completed", projA, now - 50_000),
		...Array.from({ length: 10 }, (_, idx) =>
			makeSchedEvent(
				idx + 2,
				`sched-task-b-${idx}`,
				"failed",
				projB,
				now - (idx + 1) * 1_000,
				"proj B failure",
			),
		),
	];
	const botsPort = {
		list: vi.fn(async () => [bot]),
		get: vi.fn(async () => bot),
		runs: vi.fn(async () => ({ runs, total: runs.length, offset: 0 })),
		handoffs: { list: vi.fn(async () => ({ handoffs, total: handoffs.length, offset: 0 })) },
		dispatch: {
			listEvents: vi.fn(async () => ({ events, total: events.length, offset: 0 })),
			catchUp: vi.fn(async () => ({ since: 0, waiting: [], happened: [] })),
		},
	} as unknown as BotServicePort;
	return createBotOps({
		agentDir,
		defaultCwd: projA,
		workspaceRoots: new Set([projA, projB]),
		emitEvent: vi.fn(),
		backend: { bots: botsPort },
	});
}

it("projects and fail-closed filters bot runs, handoffs, and schedule runs by projectDir", async () => {
	const { agentDir, projA, projB, linkA } = await makeWorkspacePair("i562-bots-");
	const ops = makeBotFixture(agentDir, projA, projB);
	const filteredBots = (await ops["ops.listBots"]?.({ projectDir: `${linkA}/` })) as BotSquadronMember[];
	expect(filteredBots[0]?.recentRuns?.map((r) => r.id).sort()).toEqual(["run-a", "sched-task-a"].sort());
	expect(filteredBots[0]?.recentRuns?.every((r) => r.projectDir === projA)).toBe(true);
	expect(filteredBots[0]?.handoffs?.map((h) => h.id)).toEqual(["ho-a"]);
	expect(filteredBots[0]?.status).toBe("idle");

	const filteredSched = (await ops["ops.listSchedules"]?.({ projectDir: projA })) as ScheduleEntry[];
	expect(filteredSched[0]?.lastOutcome).toBe("passed");
	expect(filteredSched[0]?.recentRuns?.map((r) => r.id)).toEqual(["sched-task-a"]);

	const relBots = (await ops["ops.listBots"]?.({ projectDir: "." })) as BotSquadronMember[];
	expect(relBots[0]?.recentRuns).toEqual([]);
	expect(relBots[0]?.handoffs).toEqual([]);
	const relSched = (await ops["ops.listSchedules"]?.({ projectDir: "." })) as ScheduleEntry[];
	expect(relSched[0]?.recentRuns).toEqual([]);
});

it("filters sessions.list by normalized cwd and includeArchived", async () => {
	const { agentDir, projA, projB, linkA } = await makeWorkspacePair("i562-sessions-");
	const metas: SessionMeta[] = [
		{ sessionId: "s-a1", cwd: projA, createdAt: 1, modifiedAt: 2, messageCount: 1, active: false },
		{ sessionId: "s-a2", cwd: projA, createdAt: 1, modifiedAt: 3, messageCount: 2, active: false },
		{ sessionId: "s-b1", cwd: projB, createdAt: 1, modifiedAt: 4, messageCount: 3, active: false },
	];
	const handlers = createSessionHandlers({
		agentDir,
		defaultCwd: projA,
		workspaceRoots: new Set([projA, projB]),
		emitEvent: vi.fn(),
		backend: {
			sessions: {
				listAllSessions: async () => metas,
				listActiveSessionRuntime: () => [],
				listArchivedSessionIds: async () => ["s-a2"],
			} as never,
		},
	});
	const listSessions = handlers["sessions.list"];
	if (!listSessions) throw new Error("Missing sessions.list handler");
	expect(((await listSessions()) as Array<{ id: string }>).map((s) => s.id)).toEqual([
		"s-a1",
		"s-a2",
		"s-b1",
	]);
	expect(((await listSessions({ cwd: `${linkA}/` })) as Array<{ id: string }>).map((s) => s.id)).toEqual([
		"s-a1",
		"s-a2",
	]);
	expect(
		((await listSessions({ cwd: projA, includeArchived: false })) as Array<{ id: string }>).map((s) => s.id),
	).toEqual(["s-a1"]);
	expect(await listSessions({ cwd: "" })).toEqual([]);
	expect(await listSessions({ cwd: "." })).toEqual([]);
});

it("removes auto-open session behavior and raw === cwd matching from mobile-gateway scripts", () => {
	const script = buildMobileWebScript();
	expect(script).not.toContain("if (!state.activeSessionId && state.sessions.length) await selectSession");
	expect(script).not.toContain("findSessionByCwd");
	expect(script).not.toContain("state.projects.find((p) => p.cwd === activeCwd)");
	expect(script).not.toContain("state.projects.find((p) => p.cwd === cwd)");
	expect(script).toContain("sameMobileCwd(");
});
