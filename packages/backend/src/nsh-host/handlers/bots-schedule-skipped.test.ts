import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotDetail, DispatchEvent } from "@drone/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import type { BotServicePort } from "../../services/bots";
import type { BotSquadronMember, NshHostContext, ScheduleEntry } from "../types";
import { createBotOps } from "./bots";

const ANALYSIS_BOT: BotDetail = {
	id: "analysis",
	name: "分析助手",
	description: "Analysis",
	source: "builtin",
	approval: "approved",
	confirmedBefore: true,
	state: "ready",
	issues: [],
	tools: ["read"],
	enabled: true,
	memoryAccess: { global: "readwrite", project: "readwrite" },
	permission: "ask",
	playbooks: [],
	working: false,
	main: false,
	overridesBuiltin: false,
	digest: "a".repeat(64),
	path: "/tmp/analysis.md",
	prompt: "You are an analyst.",
	schedule: [{ name: "晨间巡检", task: "Check pipeline", frequency: "daily", time: "09:00", enabled: true }],
};

it("maps skipped dispatch events to lastOutcome='skipped' with reason instead of 'failed' (P2-5)", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "bots-skip-"));
	onTestFinished(() => rm(agentDir, { recursive: true, force: true }));

	const events: DispatchEvent[] = [];
	const reason = "background-off: background jobs are switched off for this workspace";
	const bots = {
		list: vi.fn(async () => [{ ...ANALYSIS_BOT }]),
		get: vi.fn(async ({ id }: { id: string }) => (id === ANALYSIS_BOT.id ? ANALYSIS_BOT : null)),
		save: vi.fn(async () => ANALYSIS_BOT),
		dispatch: {
			listEvents: vi.fn(async () => ({ events: [...events].toReversed(), total: events.length, offset: 0 })),
			catchUp: vi.fn(async () => ({ since: 0, waiting: [], happened: [] })),
			runRoutineNow: vi.fn(async () => {
				events.push({
					seq: 1,
					at: Date.now(),
					kind: "skipped",
					source: "schedule",
					botId: ANALYSIS_BOT.id,
					botName: ANALYSIS_BOT.name,
					triggerId: "analysis.0@manual",
					taskId: "task-skip-1",
					project: agentDir,
					goal: "Check pipeline",
					decision: { score: null, threshold: null },
					routineName: "晨间巡检",
					reason,
				});
			}),
		},
	} as unknown as BotServicePort;

	const ctx: NshHostContext = {
		agentDir,
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		backend: { bots },
		emitEvent: vi.fn(),
	};
	const handlers = createBotOps(ctx);
	const listFn = handlers["ops.listSchedules"];
	const triggerFn = handlers["ops.triggerScheduleNow"];
	if (!listFn || !triggerFn) throw new Error("Missing schedule handlers");

	const before = (await listFn()) as ScheduleEntry[];
	expect(before[0]?.lastOutcome).toBe("idle");

	const triggered = (await triggerFn(before[0]?.id)) as ScheduleEntry;
	expect(triggered.lastOutcome).toBe("skipped");
	expect(triggered.lastError).toBe(reason);
	expect(triggered.recentRuns?.[0]).toMatchObject({ outcome: "skipped", summary: reason });

	const after = (await listFn()) as ScheduleEntry[];
	expect(after[0]?.lastOutcome).toBe("skipped");
	expect(after[0]?.lastError).toBe(reason);

	const listBotsFn = handlers["ops.listBots"];
	if (!listBotsFn) throw new Error("Missing ops.listBots handler");
	const members = (await listBotsFn()) as BotSquadronMember[];
	expect(members[0]?.recentRuns?.[0]).toMatchObject({
		status: "skipped",
		summary: reason,
	});
	expect(members[0]?.recentRuns?.[0]?.finishedAt).toBeTruthy();
});
