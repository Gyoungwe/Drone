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
import type { BotServicePort } from "../../services/bots";
import type { BotSquadronMember, NshHostContext, ScheduleEntry } from "../types";
import { createBotOps, MAX_BOT_DOC_BYTES } from "./bots";
import { formatRhythm, parseRhythm } from "./bots-helpers";

const DECISION_NONE = { score: null, threshold: null };

function makeBot(overrides: Partial<BotDetail> = {}): BotDetail {
	return {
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
	};
}

function makeHandoff(agentDir: string, now: number): HandoffRecord {
	const report = {
		verdict: "pass" as const,
		summary: "已通过所有质控指标",
		evidence: [],
		findings: [],
		questions: [],
		dropped: [],
		droppedFindings: 0,
		submissions: 1,
		submittedAt: now - 2_000,
		author: "bot" as const,
	};
	return {
		v: 1,
		handoffId: "ho-1",
		runId: "run-9",
		taskId: null,
		fromBotId: "bee",
		toBotId: "ant",
		toBotName: "分析蚁",
		toBotSource: "user",
		projectDir: agentDir,
		task: "跑单细胞质控",
		createdAt: now - 5_000,
		updatedAt: now - 2_000,
		reminded: false,
		verdictChanged: false,
		everFlagged: false,
		brief: { goal: "完成质控报告", scope: "", acceptance: "", verification: "", deliverables: "" },
		report,
		history: [],
		gateRefs: [],
		signatureValid: true,
	};
}

function makeScheduleEvent(
	overrides: Partial<DispatchEvent> & Pick<DispatchEvent, "seq" | "at" | "kind" | "triggerId">,
): DispatchEvent {
	return {
		taskId: "t-1",
		botId: "bee",
		botName: "主助手",
		source: "schedule",
		goal: "总结本月高影响因子论文",
		routineName: "文献月报",
		project: null,
		decision: DECISION_NONE,
		...overrides,
	};
}

function makeDispatchMock(
	store: Map<string, BotDetail>,
	state: { events: DispatchEvent[]; waiting: CatchUpItem[] },
) {
	const runRoutineNow = vi.fn(async ({ botId, index }: { botId: string; index: number }) => {
		const bot = store.get(botId);
		const entry = bot?.schedule[index];
		if (!bot || !entry) return;
		state.events.push(
			makeScheduleEvent({
				seq: state.events.length + 1,
				at: Date.now(),
				kind: "started",
				taskId: `manual-${state.events.length + 1}`,
				botId,
				botName: bot.name,
				triggerId: `${botId}.manual@manual`,
				goal: entry.task,
				routineName: entry.name,
			}),
		);
	});
	const dispatch = {
		listEvents: vi.fn(async ({ botId, limit }: { botId?: string; limit?: number }) => {
			const list = state.events.filter((e) => !botId || e.botId === botId).toReversed();
			return { events: list.slice(0, limit ?? 50), total: list.length, offset: 0 };
		}),
		catchUp: vi.fn(async () => ({ since: 0, waiting: state.waiting, happened: [] })),
		markSeen: vi.fn(),
		resolve: vi.fn(),
		upcoming: vi.fn(async () => []),
		onEvent: vi.fn(() => () => undefined),
		resume: vi.fn(async () => undefined),
		confirmed: vi.fn(async () => undefined),
		postUserMessage: vi.fn(async () => undefined),
		runRoutineNow,
	};
	return { dispatch, runRoutineNow };
}

function createFixture(agentDir: string, initialBots: BotDetail[]) {
	const store = new Map(initialBots.map((b) => [b.id, b]));
	const state = {
		runs: [] as SharedBotRunRecord[],
		handoffs: [] as HandoffRecord[],
		events: [] as DispatchEvent[],
		waiting: [] as CatchUpItem[],
	};
	const { dispatch, runRoutineNow } = makeDispatchMock(store, state);
	const bots: Partial<BotServicePort> = {
		list: vi.fn(async () => [...store.values()].map(({ prompt: _p, ...summary }) => summary)),
		get: vi.fn(async ({ id }: { id: string }) => store.get(id) ?? null),
		save: vi.fn(async (draft: BotDraft) => {
			const id = draft.id ?? "bee";
			const prev = store.get(id) ?? makeBot({ id });
			const next: BotDetail = {
				...prev,
				name: draft.name,
				description: draft.description,
				prompt: draft.prompt,
				tools: draft.tools,
				model: draft.model,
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
			get: vi.fn(async () => null),
			list: vi.fn(async ({ botId, limit }: { botId?: string; limit?: number }) => {
				const list = state.handoffs.filter((h) => !botId || h.toBotId === botId);
				return { handoffs: list.slice(0, limit ?? 50), total: list.length, offset: 0 };
			}),
			markHandled: vi.fn(),
			onChanged: vi.fn(() => () => undefined),
		},
		dispatch,
	};
	const ctx: NshHostContext = {
		agentDir,
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		backend: { bots: bots as BotServicePort },
		emitEvent: vi.fn(),
	};
	return { handlers: createBotOps(ctx), state, runRoutineNow };
}

async function withTempDir(prefix: string, fn: (dir: string) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

it("loads full soulContent in listBots and updates SOUL.md with validation", () =>
	withTempDir("bots-soul-", async (agentDir) => {
		const { handlers } = createFixture(agentDir, [
			makeBot({ id: "bee", prompt: "# SOUL\n原始角色提示词" }),
			makeBot({ id: "pending-bot", name: "待审助手", approval: "pending", prompt: "待审" }),
		]);
		const list = (await handlers["ops.listBots"]?.()) as BotSquadronMember[];
		expect(list.find((b) => b.id === "bee")?.soulContent).toBe("# SOUL\n原始角色提示词");
		const doc = handlers["ops.updateBotDoc"];
		expect(await doc?.("bee", "soul", "# SOUL\n更新后的提示词")).toMatchObject({
			soulContent: "# SOUL\n更新后的提示词",
		});
		await expect(doc?.("pending-bot", "soul", "edit")).rejects.toMatchObject({ code: "BOT_UNAPPROVED" });
		await expect(doc?.("bee", "soul", 123)).rejects.toMatchObject({ code: "INVALID_ARGS" });
		await expect(doc?.("bee", "soul", "x".repeat(MAX_BOT_DOC_BYTES + 1))).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}));

it("writes real MEMORY.md with 0o600 permissions, drops bot-notes, and blocks symlinks/traversal", () =>
	withTempDir("bots-mem-", async (agentDir) =>
		withTempDir("bots-outside-", async (outside) => {
			const { handlers } = createFixture(agentDir, [makeBot({ id: "bee" }), makeBot({ id: "ant" })]);
			const doc = handlers["ops.updateBotDoc"];
			expect(await doc?.("bee", "memory", "# MEMORY\n- 偏好中文回复\n")).toMatchObject({
				memoryContent: "# MEMORY\n- 偏好中文回复\n",
			});
			const memPath = join(agentDir, "agents", "bee", "MEMORY.md");
			expect(await readFile(memPath, "utf8")).toBe("# MEMORY\n- 偏好中文回复\n");
			if (process.platform !== "win32") expect((await stat(memPath)).mode & 0o777).toBe(0o600);
			expect(existsSync(join(agentDir, "drone", "nsh", "bot-notes.json"))).toBe(false);
			const list = (await handlers["ops.listBots"]?.()) as BotSquadronMember[];
			expect(list.find((b) => b.id === "bee")?.memoryContent).toBe("# MEMORY\n- 偏好中文回复\n");
			const secret = join(outside, "secret.md");
			await writeFile(secret, "DO_NOT_OVERWRITE", "utf8");
			await mkdir(join(agentDir, "agents", "ant"), { recursive: true });
			await symlink(secret, join(agentDir, "agents", "ant", "MEMORY.md"));
			await expect(doc?.("ant", "memory", "pwned")).rejects.toMatchObject({ code: "INVALID_PATH" });
			expect(await readFile(secret, "utf8")).toBe("DO_NOT_OVERWRITE");
			await expect(handlers["ops.listBots"]?.()).rejects.toMatchObject({ code: "INVALID_PATH" });
			await expect(doc?.("../escape", "memory", "x")).rejects.toMatchObject({ code: "NOT_FOUND" });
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
	for (const expr of [
		"每天 08:30",
		"工作日 09:00",
		"每周一三五 09:00",
		"每小时",
		"每 6 小时",
		"每月 15 日 10:00",
	]) {
		const parsed = parseRhythm(expr);
		expect(parseRhythm(formatRhythm({ name: "t", task: "t", enabled: true, ...parsed }))).toEqual(parsed);
	}
	for (const bad of [
		"",
		"每天 25:00",
		"每天 09:60",
		"每周八 09:00",
		"每 0 小时",
		"每 25 小时",
		"每月 32 日 09:00",
	]) {
		expect(() => parseRhythm(bad)).toThrowError(/时间|星期|小时|日期|周期/u);
	}
});

it("supports independent task prompt, updates, history hydration, and triggerScheduleNow", () =>
	withTempDir("bots-sched-", async (agentDir) => {
		const { handlers, state, runRoutineNow } = createFixture(agentDir, [makeBot({ id: "bee" })]);
		const created = (await handlers["ops.createSchedule"]?.({
			botId: "bee",
			title: "文献晨报",
			task: "检索最近 24 小时单细胞文献并生成摘要",
			rhythm: "每周一、三、五 08:30",
		})) as ScheduleEntry;
		expect(created).toMatchObject({
			title: "文献晨报",
			task: "检索最近 24 小时单细胞文献并生成摘要",
			rhythm: "每周一三五 08:30",
			lastOutcome: "idle",
		});
		const fallback = (await handlers["ops.createSchedule"]?.({
			botId: "bee",
			title: "每周复盘",
			rhythm: "工作日 18:00",
		})) as ScheduleEntry;
		expect(fallback).toMatchObject({ task: "每周复盘", rhythm: "工作日 18:00" });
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
		const listed = (await handlers["ops.listSchedules"]?.()) as ScheduleEntry[];
		expect(listed.find((s) => s.title === "文献月报")).toMatchObject({
			lastOutcome: "passed",
			recentRuns: [expect.objectContaining({ id: "t-1", outcome: "passed", summary: "已汇总 12 篇论文" })],
		});
		const triggered = (await handlers["ops.triggerScheduleNow"]?.(updated.id)) as ScheduleEntry;
		expect(runRoutineNow).toHaveBeenCalledWith({ botId: "bee", index: 0 });
		expect(triggered.lastOutcome).toBe("running");
		expect(triggered.lastRunAt).toBeTruthy();
	}));
