import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	BotDetail,
	BotDraft,
	CatchUpItem,
	DispatchEvent,
	HandoffRecord,
	BotRunRecord as SharedBotRunRecord,
} from "@drone/shared";
import { expect, it, vi } from "vitest";
import { nextDue } from "../../dispatch/routines";
import type { BotServicePort } from "../../services/bots";
import type { BotSquadronMember, NshHostContext, ScheduleEntry } from "../types";
import { createBotOps, MAX_BOT_DOC_BYTES } from "./bots";
import { formatRhythm, parseRhythm } from "./bots-helpers";

const DECISION_NONE = { score: null, threshold: null };

const rejectsCode = (p: Promise<unknown> | unknown, code: string) =>
	expect(p).rejects.toMatchObject({ code });

const makeBot = (overrides: Partial<BotDetail> = {}): BotDetail => ({
	id: "bee",
	name: "主助手",
	description: "科研统筹",
	source: "user",
	approval: "approved",
	confirmedBefore: true,
	state: "ready",
	issues: [],
	tools: ["read"],
	enabled: true,
	memoryAccess: { global: "readwrite", project: "readwrite" },
	permission: "ask",
	schedule: [],
	playbooks: [],
	working: false,
	main: true,
	overridesBuiltin: false,
	digest: "a".repeat(64),
	path: "/tmp/bee.md",
	prompt: "# SOUL\n你是主助手。",
	...overrides,
});

const makeHandoff = (agentDir: string, now: number) =>
	({
		v: 1,
		handoffId: "ho-1",
		runId: "run-9",
		taskId: null,
		fromBotId: "bee",
		toBotId: "ant",
		toBotName: "分析蚁",
		projectDir: agentDir,
		task: "跑单细胞质控",
		createdAt: now - 5_000,
		updatedAt: now - 2_000,
		brief: { goal: "完成质控报告" },
		report: { verdict: "pass", summary: "已通过所有质控指标", submittedAt: now - 2_000 },
	}) as unknown as HandoffRecord;

const makeScheduleEvent = (
	o: Partial<DispatchEvent> & Pick<DispatchEvent, "seq" | "at" | "kind" | "triggerId">,
): DispatchEvent => ({
	taskId: "t-1",
	botId: "bee",
	botName: "主助手",
	source: "schedule",
	goal: "总结本月高影响因子论文",
	routineName: "文献月报",
	project: null,
	decision: DECISION_NONE,
	...o,
});

function createFixture(agentDir: string, initialBots: BotDetail[]) {
	const store = new Map(initialBots.map((b) => [b.id, b]));
	const state = {
		runs: [] as SharedBotRunRecord[],
		handoffs: [] as HandoffRecord[],
		events: [] as DispatchEvent[],
		waiting: [] as CatchUpItem[],
	};
	const runRoutineNow = vi.fn(async ({ botId, index }: { botId: string; index: number }) => {
		const bot = store.get(botId);
		const entry = bot?.schedule[index];
		if (!bot || !entry) return;
		const seq = state.events.length + 1;
		state.events.push(
			makeScheduleEvent({
				seq,
				at: Date.now(),
				kind: "started",
				taskId: `manual-${seq}`,
				botId,
				botName: bot.name,
				triggerId: `${botId}.manual@manual`,
				goal: entry.task,
				routineName: entry.name,
			}),
		);
	});
	const bots = {
		list: vi.fn(async () => [...store.values()].map(({ prompt: _p, ...summary }) => summary)),
		get: vi.fn(async ({ id }: { id: string }) => store.get(id) ?? null),
		save: vi.fn(async (draft: BotDraft) => {
			const id = draft.id ?? "bee";
			const prev = store.get(id) ?? makeBot({ id });
			const next: BotDetail = {
				...prev,
				...draft,
				id,
				schedule: draft.schedule ?? prev.schedule,
				enabled: draft.enabled ?? prev.enabled,
			};
			store.set(id, next);
			return next;
		}),
		runs: vi.fn(async ({ botId, limit }: { botId?: string; limit?: number }) => {
			const list = state.runs
				.filter((r) => !botId || r.botId === botId)
				.toSorted((a, b) => b.startedAt - a.startedAt);
			return { runs: list.slice(0, limit ?? 50), total: list.length, offset: 0 };
		}),
		handoffs: {
			list: vi.fn(async ({ botId, limit }: { botId?: string; limit?: number }) => {
				const list = state.handoffs.filter((h) => !botId || h.toBotId === botId);
				return { handoffs: list.slice(0, limit ?? 50), total: list.length, offset: 0 };
			}),
		},
		dispatch: {
			listEvents: vi.fn(async ({ botId, limit }: { botId?: string; limit?: number }) => {
				const list = state.events.filter((e) => !botId || e.botId === botId).toReversed();
				return { events: list.slice(0, limit ?? 50), total: list.length, offset: 0 };
			}),
			catchUp: vi.fn(async () => ({ since: 0, waiting: state.waiting, happened: [] })),
			runRoutineNow,
		},
	} as unknown as BotServicePort;
	const ctx: NshHostContext = {
		agentDir,
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		backend: { bots },
		emitEvent: vi.fn(),
	};
	return { handlers: createBotOps(ctx), state, runRoutineNow };
}

const withTempDir = async (prefix: string, fn: (dir: string) => Promise<void>) => {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	return fn(dir).finally(() => rm(dir, { recursive: true, force: true }));
};

it("loads full soulContent in listBots and updates SOUL.md with validation", () =>
	withTempDir("bots-soul-", async (agentDir) => {
		const { handlers } = createFixture(agentDir, [
			makeBot({ id: "bee", prompt: "# SOUL\n原始角色提示词" }),
			makeBot({ id: "pending-bot", name: "待审助手", approval: "pending", prompt: "待审" }),
		]);
		const list = (await handlers["ops.listBots"]?.()) as BotSquadronMember[];
		expect(list.find((b) => b.id === "bee")?.soulContent).toBe("# SOUL\n原始角色提示词");
		const doc = handlers["ops.updateBotDoc"];
		const nextSoul = "# SOUL\n更新后的提示词";
		expect(await doc?.("bee", "soul", nextSoul)).toMatchObject({ soulContent: nextSoul });
		const overUtf8 = "中".repeat(Math.floor(MAX_BOT_DOC_BYTES / 3) + 1);
		expect(overUtf8.length).toBeLessThan(MAX_BOT_DOC_BYTES);
		for (const kind of ["soul", "memory"])
			await rejectsCode(doc?.("pending-bot", kind, "x"), "BOT_UNAPPROVED");
		for (const args of [
			["soul", 123],
			["soul", overUtf8],
			["memory", overUtf8],
		])
			await rejectsCode(doc?.("bee", ...args), "INVALID_ARGS");
	}));

it("writes real MEMORY.md with 0o600 permissions, drops bot-notes, and blocks symlinks/traversal", () =>
	withTempDir("bots-mem-", async (agentDir) =>
		withTempDir("bots-outside-", async (outside) => {
			const bots = ["bee", "ant", "con"].map((id) => makeBot({ id }));
			const { handlers } = createFixture(agentDir, bots);
			const listBots = createFixture(agentDir, bots.slice(0, 2)).handlers["ops.listBots"];
			const doc = handlers["ops.updateBotDoc"];
			const antDir = join(agentDir, "agents", "ant");
			const antMem = join(antDir, "MEMORY.md");
			await rejectsCode(doc?.("con", "memory", "win-reserved"), "INVALID_ARGS");
			const note = "# MEMORY\n- 偏好中文回复\n";
			expect(await doc?.("bee", "memory", note)).toMatchObject({ memoryContent: note });
			const memPath = join(agentDir, "agents", "bee", "MEMORY.md");
			expect(await readFile(memPath, "utf8")).toBe(note);
			if (process.platform !== "win32") expect((await stat(memPath)).mode & 0o777).toBe(0o600);
			expect(existsSync(join(agentDir, "drone", "nsh", "bot-notes.json"))).toBe(false);
			const secret = join(outside, "secret.md");
			await writeFile(secret, "DO_NOT_OVERWRITE", "utf8");
			await mkdir(antDir, { recursive: true });
			await symlink(secret, antMem);
			await rejectsCode(doc?.("ant", "memory", "pwned"), "INVALID_PATH");
			expect(await readFile(secret, "utf8")).toBe("DO_NOT_OVERWRITE");
			await rm(antMem, { force: true });
			await mkdir(antMem);
			await rejectsCode(doc?.("ant", "memory", "overwrite-dir"), "INVALID_PATH");
			await rm(antMem, { recursive: true, force: true });
			await writeFile(antMem, "y".repeat(MAX_BOT_DOC_BYTES + 1), "utf8");
			await rejectsCode(listBots?.(), "INVALID_ARGS");
			await rm(antDir, { recursive: true, force: true });
			await symlink(outside, antDir);
			await rejectsCode(doc?.("ant", "memory", "parent-escape"), "INVALID_PATH");
			await rejectsCode(listBots?.(), "INVALID_PATH");
			await rm(join(agentDir, "agents"), { recursive: true, force: true });
			await symlink(outside, join(agentDir, "agents"));
			await rejectsCode(doc?.("bee", "memory", "agents-root-escape"), "INVALID_PATH");
			await rejectsCode(listBots?.(), "INVALID_PATH");
			await rejectsCode(doc?.("../escape", "memory", "x"), "NOT_FOUND");
		}),
	));

it("hydrates running/blocked status, reverse-chronological runs with title, and in/out handoffs", () =>
	withTempDir("bots-hydrate-", async (agentDir) => {
		const { handlers, state } = createFixture(agentDir, [
			makeBot({ id: "bee", name: "主助手" }),
			makeBot({ id: "ant", name: "分析蚁" }),
			makeBot({ id: "beetle", name: "文献甲虫" }),
		]);
		const now = Date.now();
		state.runs = Array.from({ length: 10 }, (_, idx) => ({
			runId: `run-${idx}`,
			botId: "ant",
			botName: "分析蚁",
			source: "user" as const,
			parentSessionId: "s-parent",
			childSessionId: `s-${idx}`,
			projectDir: agentDir,
			startedAt: now - (10 - idx) * 60_000,
			...(idx < 9 ? { endedAt: now - (10 - idx) * 60_000 + 15_000 } : {}),
			status: idx === 9 ? "running" : "done",
			task: `分析任务 #${idx}`,
			summary: `摘要 #${idx}`,
		}));
		state.handoffs = [makeHandoff(agentDir, now)];
		state.waiting = [
			{
				taskId: "t-block",
				kind: "blocked",
				botId: "beetle",
				botName: "文献甲虫",
				source: "schedule",
				goal: "同步文献",
				at: now - 1_000,
				project: null,
				reason: "需要登录机构账号",
			},
		];
		const list = (await handlers["ops.listBots"]?.()) as BotSquadronMember[];
		const ant = list.find((b) => b.id === "ant");
		expect(ant).toMatchObject({ status: "running", progressText: "分析任务 #9" });
		expect(ant?.recentRuns).toHaveLength(8);
		expect(ant?.recentRuns?.[0]).toMatchObject({ id: "run-9", title: "分析任务 #9", status: "running" });
		expect(ant?.recentRuns?.[1]).toMatchObject({ id: "run-8", title: "分析任务 #8", durationMs: 15_000 });
		expect(ant?.handoffs?.[0]).toMatchObject({
			id: "ho-1",
			peerName: "主助手",
			direction: "in",
			status: "pass",
		});
		expect(ant?.handoffSummary).toContain("主助手");
		expect(list.find((b) => b.id === "bee")?.handoffs?.[0]).toMatchObject({
			peerName: "分析蚁",
			direction: "out",
		});
		const afterDoc = (await handlers["ops.updateBotDoc"]?.(
			"bee",
			"soul",
			"# SOUL\n已更新",
		)) as BotSquadronMember;
		expect(afterDoc.handoffs?.[0]).toMatchObject({ id: "ho-1", peerName: "分析蚁", direction: "out" });
		expect(list.find((b) => b.id === "beetle")).toMatchObject({
			status: "blocked",
			progressText: "需要登录机构账号",
		});
	}));

it("parses and formats daily, weekdays, multi-weekday, hourly, and monthly rhythms", () => {
	const wd = ["mon", "tue", "wed", "thu", "fri"] as const;
	const cases: Array<[string, ReturnType<typeof parseRhythm>]> = [
		["每天 08:30", { frequency: "daily", time: "08:30" }],
		["每日 9:05", { frequency: "daily", time: "09:05" }],
		["daily 07:00", { frequency: "daily", time: "07:00" }],
		["工作日 09:00", { frequency: "weekly", time: "09:00", weekdays: [...wd] }],
		["每个工作日 08:30", { frequency: "weekly", time: "08:30", weekdays: [...wd] }],
		["weekdays 10:00", { frequency: "weekly", time: "10:00", weekdays: [...wd] }],
		["每周一三五 09:00", { frequency: "weekly", time: "09:00", weekdays: ["mon", "wed", "fri"] }],
		["每周一、三、五 09:30", { frequency: "weekly", time: "09:30", weekdays: ["mon", "wed", "fri"] }],
		["每周日 20:00", { frequency: "weekly", time: "20:00", weekdays: ["sun"] }],
		["每小时", { frequency: "hourly", everyHours: 1, time: "00:00" }],
		["每 4 小时 01:15", { frequency: "hourly", everyHours: 4, time: "01:15" }],
		["每 24 小时 08:00", { frequency: "daily", time: "08:00" }],
		["每月 15 日 10:00", { frequency: "monthly", monthDay: 15, time: "10:00" }],
	];
	for (const [expr, expected] of cases) expect(parseRhythm(expr)).toEqual(expected);
	const exprs =
		"每天 08:30|工作日 09:00|每周一三五 09:00|每周五 18:00|每小时|每 6 小时|每月 1 日 09:00|每月 29 日 09:00|每月 31 日 09:00";
	for (const expr of exprs.split("|")) {
		const parsed = parseRhythm(expr);
		const entry = { name: "t", task: "t", enabled: true, ...parsed };
		expect(parseRhythm(formatRhythm(entry))).toEqual(parsed);
		expect(nextDue(entry, Date.UTC(2026, 1, 1, 0, 0))).toBeGreaterThan(Date.UTC(2026, 1, 1, 0, 0));
	}
	for (const bad of "|每天 25:00|每天 09:60|每周八 09:00|每 0 小时|每 25 小时|每月 32 日 09:00".split("|"))
		expect(() => parseRhythm(bad)).toThrowError(/时间|星期|小时|日期|周期/u);
});

it("rejects invalid schedule arguments and pending-bot schedule mutations", () =>
	withTempDir("bots-sched-guard-", async (agentDir) => {
		const pending = makeBot({
			id: "pending-bot",
			approval: "pending",
			schedule: [{ name: "待审巡航", task: "待审", frequency: "daily", time: "09:00", enabled: true }],
		});
		const { handlers } = createFixture(agentDir, [makeBot({ id: "bee" }), pending]);
		const create = handlers["ops.createSchedule"];
		const update = handlers["ops.updateSchedule"];
		const created = (await create?.({
			botId: "bee",
			title: "常规巡航",
			rhythm: "每天 09:00",
		})) as ScheduleEntry;
		for (const call of [
			create?.({ botId: "bee", title: "x", task: 123, rhythm: "每天 09:00" }),
			update?.(created.id, { task: 123 }),
			update?.(created.id, { enabled: "false" }),
		])
			await rejectsCode(call, "INVALID_ARGS");
		const pendingId = (((await handlers["ops.listSchedules"]?.()) ?? []) as ScheduleEntry[]).find(
			(s) => s.botId === "pending-bot",
		)?.id;
		for (const call of [
			create?.({ botId: "pending-bot", title: "x", rhythm: "每天 09:00" }),
			update?.(pendingId, { enabled: false }),
			handlers["ops.triggerScheduleNow"]?.(pendingId),
			handlers["ops.deleteSchedule"]?.(pendingId),
		])
			await rejectsCode(call, "BOT_UNAPPROVED");
	}));

it("supports independent task prompt, updates, history hydration, and triggerScheduleNow", () =>
	withTempDir("bots-sched-", async (agentDir) => {
		const { handlers, state, runRoutineNow } = createFixture(agentDir, [makeBot({ id: "bee" })]);
		const created = (await handlers["ops.createSchedule"]?.({
			botId: "bee",
			title: "文献晨报",
			task: "检索最近 24 小时单细胞文献并生成摘要",
			rhythm: "每周一、三、五 08:30",
		})) as ScheduleEntry;
		expect(created).toMatchObject({ title: "文献晨报", rhythm: "每周一三五 08:30", lastOutcome: "idle" });
		expect(created.task).toBe("检索最近 24 小时单细胞文献并生成摘要");
		expect(
			await handlers["ops.createSchedule"]?.({ botId: "bee", title: "每周复盘", rhythm: "工作日 18:00" }),
		).toMatchObject({ task: "每周复盘", rhythm: "工作日 18:00" });
		const updated = (await handlers["ops.updateSchedule"]?.(created.id, {
			title: "文献月报",
			task: "总结本月高影响因子论文",
			rhythm: "每月 1 日 09:00",
			enabled: false,
		})) as ScheduleEntry;
		expect(updated).toMatchObject({ title: "文献月报", rhythm: "每月 1 日 09:00", enabled: false });
		const now = Date.now();
		state.events = [
			makeScheduleEvent({ seq: 1, at: now - 60_000, kind: "started", triggerId: `${updated.id}@auto` }),
			makeScheduleEvent({
				seq: 2,
				at: now - 30_000,
				kind: "completed",
				triggerId: `${updated.id}@auto`,
				summary: "已汇总 12 篇论文",
				verdict: "pass",
			}),
		];
		const listed = ((await handlers["ops.listSchedules"]?.()) ?? []) as ScheduleEntry[];
		expect(listed.find((s) => s.title === "文献月报")).toMatchObject({
			lastOutcome: "passed",
			recentRuns: [expect.objectContaining({ id: "t-1", outcome: "passed", summary: "已汇总 12 篇论文" })],
		});
		runRoutineNow.mockResolvedValueOnce(undefined);
		const trigger = handlers["ops.triggerScheduleNow"];
		const silent = (await trigger?.(updated.id)) as ScheduleEntry;
		expect(silent.lastOutcome).toBe("running");
		expect(Date.parse(silent.lastRunAt ?? "")).toBeGreaterThanOrEqual(now - 1_000);
		const triggered = (await trigger?.(updated.id)) as ScheduleEntry;
		expect(runRoutineNow).toHaveBeenCalledWith({ botId: "bee", index: 0 });
		expect(triggered.lastOutcome).toBe("running");
		expect(triggered.lastRunAt).toBeTruthy();
	}));
