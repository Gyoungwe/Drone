import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DispatchEvent, HandoffRecord, SessionEvent } from "@drone/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import type { BotHostRuntime } from "../bots/host-runtime";
import { createBackgroundJobsService } from "../services/p5-background-jobs-service";
import { type DispatchBotDescriptor, type DispatchRunInput, HostDispatcher } from "./dispatcher";
import {
	clampDispatchBudget,
	createHostDispatchHost,
	DEFAULT_DISPATCH_BUDGET,
	type DispatchSessionRunner,
	executeBotDispatchCommand,
} from "./host";
import { DispatchStore } from "./store";

const REVIEW_BOT: DispatchBotDescriptor = {
	id: "review",
	name: "审核助手",
	enabled: true,
	bundled: true,
	bundledVerified: true,
	idDerived: false,
	sourcePath: "/bundled/review.md",
	sha256: "a".repeat(64),
};

function makeHandoff(overrides: Partial<HandoffRecord> = {}): HandoffRecord {
	const now = Date.now();
	return {
		v: 1,
		handoffId: "ho-review-1",
		runId: "run-review-1",
		taskId: null,
		fromBotId: "main",
		toBotId: "review",
		toBotName: "审核助手",
		toBotSource: "builtin",
		projectDir: null,
		task: "每周巡检",
		createdAt: now,
		updatedAt: now,
		reminded: false,
		verdictChanged: false,
		everFlagged: false,
		brief: { goal: "每周巡检", scope: "", acceptance: "", verification: "", deliverables: "" },
		report: {
			verdict: "pass",
			summary: "已完成本周巡检，发现 1 条高杠杆建议",
			evidence: [],
			findings: [],
			questions: [],
			dropped: [],
			droppedFindings: 0,
			submissions: 1,
			submittedAt: now,
			author: "bot",
		},
		history: [],
		gateRefs: [],
		signatureValid: true,
		...overrides,
	};
}

function makeRunInput(cwd: string, overrides: Partial<DispatchRunInput> = {}): DispatchRunInput {
	return {
		bot: REVIEW_BOT,
		prompt: "执行每周巡检",
		source: "schedule",
		cwd,
		trigger: { by: "host", source: "schedule", triggerId: "review.abc@auto", taskId: "task-1" },
		noProject: true,
		signal: new AbortController().signal,
		...overrides,
	};
}

it("clamps budget overrides strictly downward against host defaults", () => {
	expect(clampDispatchBudget()).toEqual(DEFAULT_DISPATCH_BUDGET);
	expect(clampDispatchBudget({ maxEffectiveTokens: 60_000, maxWallMs: 180_000, maxTurns: 8 })).toEqual({
		maxEffectiveTokens: 60_000,
		maxWallMs: 180_000,
		maxTurns: 8,
	});
	// Attempting to loosen beyond defaults is strictly capped at defaults
	expect(
		clampDispatchBudget({ maxEffectiveTokens: 99_999_999, maxWallMs: 999_999_999, maxTurns: 999 }),
	).toEqual(DEFAULT_DISPATCH_BUDGET);
	// Invalid, zero, negative, non-finite, and non-number overrides fail closed (throw RangeError)
	for (const bad of [
		{ maxEffectiveTokens: -1 },
		{ maxEffectiveTokens: 0 },
		{ maxEffectiveTokens: 0.5 },
		{ maxWallMs: 0 },
		{ maxWallMs: -100 },
		{ maxTurns: Number.NaN },
		{ maxEffectiveTokens: Number.POSITIVE_INFINITY },
		{ maxWallMs: Number.NEGATIVE_INFINITY },
		{ maxTurns: "8" as unknown as number },
		{ maxEffectiveTokens: null as unknown as number },
		null as unknown as Record<string, number>,
		[] as unknown as Record<string, number>,
	]) {
		expect(() => clampDispatchBudget(bad)).toThrow(RangeError);
	}
});

it("fails closed before session creation on invalid budget or already-aborted signal", async () => {
	const dir = await mkdtemp(join(tmpdir(), "dispatch-failclosed-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));

	const createSession = vi.fn();
	const prompt = vi.fn();
	const runner: DispatchSessionRunner = {
		createSession,
		prompt,
		closeSession: vi.fn(async () => undefined),
		bots: { store: vi.fn() },
	};

	await expect(
		executeBotDispatchCommand(
			runner,
			dir,
			{ get: vi.fn(async () => null) },
			makeRunInput(dir, { budget: { maxEffectiveTokens: Number.NaN } }),
		),
	).rejects.toThrow(RangeError);
	expect(createSession).not.toHaveBeenCalled();

	const aborted = new AbortController();
	aborted.abort();
	const res = await executeBotDispatchCommand(
		runner,
		dir,
		{ get: vi.fn(async () => null) },
		makeRunInput(dir, { signal: aborted.signal }),
	);
	expect(res).toEqual({ exitCode: 1, error: "dispatch-aborted" });
	expect(createSession).not.toHaveBeenCalled();
	expect(prompt).not.toHaveBeenCalled();
});

it("returns real handoff and accumulated parent+child token usage from executeBotDispatchCommand (G3)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "dispatch-host-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));

	const listeners = new Set<(sessionId: string, event: SessionEvent) => void>();
	const handoff = makeHandoff();
	const runner: DispatchSessionRunner = {
		createSession: vi.fn(async () => ({ sessionId: "parent-s1" }) as never),
		closeSession: vi.fn(async () => undefined),
		onEvent: (fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		prompt: vi.fn(async () => {
			for (const fn of listeners) {
				fn("parent-s1", {
					type: "subagent_lifecycle",
					childSessionId: "child-s1",
					runId: "run-review-1",
					handoffId: "ho-review-1",
					botName: "review",
					lifecycleState: "running",
				} as unknown as SessionEvent);
				fn("child-s1", {
					type: "message_end",
					message: {
						role: "assistant",
						usage: { input: 3000, output: 1200, cacheRead: 4000, cacheWrite: 500, cost: { total: 0.03 } },
					},
				} as unknown as SessionEvent);
			}
		}),
		bots: {
			store: vi.fn(async () => {
				throw new Error("not needed");
			}),
		},
	};

	const result = await executeBotDispatchCommand(
		runner,
		dir,
		{ get: vi.fn(async (id: string) => (id === "ho-review-1" ? handoff : null)) },
		makeRunInput(dir),
	);

	expect(result.exitCode).toBe(0);
	expect(result.handoff?.handoffId).toBe("ho-review-1");
	expect(result.handoff?.report?.verdict).toBe("pass");
	expect(result.handoff?.report?.summary).toContain("发现 1 条高杠杆建议");
	expect(result.usage).toEqual({
		input: 3000,
		output: 1200,
		cacheRead: 4000,
		cacheWrite: 500,
		cost: 0.03,
		totalTokens: { tokens: 8700 },
	});
});

it("aborts run when tightened effective token budget is exceeded and still returns collected usage", async () => {
	const dir = await mkdtemp(join(tmpdir(), "dispatch-budget-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));

	const listeners = new Set<(sessionId: string, event: SessionEvent) => void>();
	const abort = vi.fn(async () => undefined);
	const runner: DispatchSessionRunner = {
		createSession: vi.fn(async () => ({ sessionId: "s-budget" }) as never),
		closeSession: vi.fn(async () => undefined),
		abort,
		onEvent: (fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		prompt: vi.fn(async () => {
			for (const fn of listeners) {
				fn("s-budget", {
					type: "message_end",
					message: {
						role: "assistant",
						usage: { input: 50_000, output: 15_000, cacheRead: 100_000, cacheWrite: 1_000 },
					},
				} as unknown as SessionEvent);
			}
		}),
		bots: {
			store: vi.fn(async () => {
				throw new Error("unused");
			}),
		},
	};

	const result = await executeBotDispatchCommand(
		runner,
		dir,
		{ get: vi.fn(async () => null) },
		makeRunInput(dir, { budget: { maxEffectiveTokens: 60_000 } }),
	);

	expect(abort).toHaveBeenCalledWith("s-budget");
	expect(result.exitCode).toBe(1);
	expect(result.error).toBe("budget-tokens-exceeded");
	expect(result.usage?.input).toBe(50_000);
	expect(result.usage?.output).toBe(15_000);
});

function makeLedgerTestBots(): BotHostRuntime {
	return {
		readRoster: vi.fn(async () => [
			{
				...REVIEW_BOT,
				schedule: [],
				description: "review",
				tools: ["read"],
				skills: [],
				extensions: [],
				memoryAccess: {},
				permission: "ask" as const,
				calls: [],
				prompt: "review",
				sourceKind: "bundled" as const,
			},
		]),
		isConfirmed: () => true,
	} as unknown as BotHostRuntime;
}

it("records real background spend into p5-spend-ledger.json and emits handoff in DispatchEvent (G3)", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "dispatch-ledger-"));
	const dailyDir = join(agentDir, "daily");
	onTestFinished(() => rm(agentDir, { recursive: true, force: true }));

	await createBackgroundJobsService({ agentDir, clock: () => new Date() }).setEnabled(dailyDir, true);
	const host = createHostDispatchHost({
		agentDir,
		dailyDir,
		bots: makeLedgerTestBots(),
		trustDecision: () => true,
		runBotCommand: async () => ({
			exitCode: 0,
			handoff: makeHandoff(),
			usage: {
				input: 4000,
				output: 1500,
				cacheRead: 2500,
				cacheWrite: 300,
				cost: 0.02,
				totalTokens: { tokens: 8300 },
			},
		}),
	});

	const dispatcher = new HostDispatcher(new DispatchStore(agentDir), host);
	const observedEvents: DispatchEvent[] = [];
	const done = new Promise<void>((resolve) => {
		dispatcher.onEvent((ev) => {
			observedEvents.push(ev);
			if (ev.kind === "completed" || ev.kind === "failed") resolve();
		});
	});
	await dispatcher.apply((txn) =>
		txn.receive({
			source: "schedule",
			botId: "review",
			botName: "审核助手",
			goal: "每周巡检",
			routineName: "每周科研工作台进化巡检",
			project: null,
			key: "schedule:review.abc@auto",
			triggerId: "review.abc@auto",
		}),
	);
	await dispatcher.pump();
	await done;

	expect(observedEvents.find((e) => e.kind === "completed")).toMatchObject({
		botId: "review",
		handoffId: "ho-review-1",
		verdict: "pass",
		summary: "已完成本周巡检，发现 1 条高杠杆建议",
	});
	const ledger = JSON.parse(await readFile(join(agentDir, "drone", "p5-spend-ledger.json"), "utf8")) as Array<
		Record<string, number>
	>;
	expect(ledger[0]).toMatchObject({
		tokens: 5800,
		inputTokens: 4000,
		outputTokens: 1500,
		cacheReadTokens: 2500,
		cacheWriteTokens: 300,
	});
});

it("aborts and closes session without calling prompt when AbortSignal fires during async createSession (Carbon R1 #5)", async () => {
	const ac = new AbortController();
	const prompt = vi.fn(async () => undefined);
	const abort = vi.fn(async () => undefined);
	const closeSession = vi.fn(async () => undefined);
	const runner: DispatchSessionRunner = {
		createSession: async () => {
			ac.abort();
			return { sessionId: "s-race", cwd: "/tmp", title: "race", updatedAt: 0 } as never;
		},
		prompt,
		abort,
		closeSession,
		bots: {
			store: async () =>
				({ listRunRecords: () => [], readHandoff: () => undefined, listHandoffs: () => [] }) as never,
		},
	};
	const res = await executeBotDispatchCommand(
		runner,
		"/tmp",
		{ get: async () => null },
		{
			bot: {
				id: "review",
				name: "审核助手",
				enabled: true,
				bundled: true,
				bundledVerified: true,
				idDerived: false,
				sourcePath: "/tmp/review.md",
				sha256: "a".repeat(64),
			},
			cwd: "/tmp",
			prompt: "weekly audit",
			source: "schedule",
			trigger: { source: "schedule", taskId: "t-race", triggerId: "review.weekly@auto", by: "host" },
			noProject: false,
			signal: ac.signal,
		},
	);
	expect(res).toMatchObject({ exitCode: 1, error: "dispatch-aborted" });
	expect(prompt).not.toHaveBeenCalled();
	expect(abort).toHaveBeenCalledWith("s-race");
	expect(closeSession).toHaveBeenCalledWith("s-race");
});
