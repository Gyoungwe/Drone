import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotDetail, BotDraft, DispatchEvent } from "@drone/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import type { BotServicePort } from "../../services/bots";
import type { BackgroundJobsServicePort } from "../../services/p5-background-jobs-service";
import type { EnableScheduleTemplateResult, NshHostContext, ScheduleEntry, ScheduleTemplate } from "../types";
import { createBotOps } from "./bots";
import {
	isVerifiedReadOnlyReviewTemplate,
	normalizeScheduleBotId,
	WEEKLY_RSI_AUDIT_TEMPLATE_ID,
} from "./bots-templates";

function makeReviewBot(overrides: Partial<BotDetail> = {}): BotDetail {
	return {
		id: "review",
		name: "审核助手",
		description: "只读审核",
		source: "builtin",
		approval: "builtin",
		confirmedBefore: true,
		state: "ready",
		issues: [],
		tools: ["read", "grep", "find", "ls", "bot_report"],
		enabled: true,
		memoryAccess: { global: "off", project: "read" },
		permission: "ask",
		schedule: [],
		playbooks: [],
		working: false,
		main: false,
		overridesBuiltin: false,
		digest: "b".repeat(64),
		path: "/tmp/review.md",
		prompt: "You are the review bot.",
		...overrides,
	};
}

function makeBackgroundJobsMock(initialEnabled: boolean): BackgroundJobsServicePort {
	let bgEnabled = initialEnabled;
	const status = () => ({
		enabled: bgEnabled,
		exhausted: false,
		usedTokens: 0,
		dailyTokenLimit: 10_000_000,
		dayKey: "2026-12-24",
		unknownUsage: false,
	});
	return {
		getStatus: vi.fn(async () => status()),
		setEnabled: vi.fn(async (_cwd: string, enabled: boolean) => {
			bgEnabled = enabled;
			return status();
		}),
		setDailyTokenLimit: vi.fn(),
	};
}

async function createTemplateFixture(initialBots: BotDetail[], bgInitiallyEnabled = false) {
	const agentDir = await mkdtemp(join(tmpdir(), "bots-tpl-"));
	onTestFinished(() => rm(agentDir, { recursive: true, force: true }));

	const store = new Map(initialBots.map((b) => [b.id, b]));
	const events: DispatchEvent[] = [];
	const approve = vi.fn(async ({ id, digest }: { id: string; digest: string }) => {
		const bot = store.get(id);
		if (!bot || bot.source === "builtin") throw new Error(`bot-not-found: ${id}`);
		if (bot.digest !== digest) throw new Error(`bot-definition-changed: ${id}`);
		const approved: BotDetail = { ...bot, approval: "approved", confirmedBefore: true, state: "ready" };
		store.set(id, approved);
		const { prompt: _p, ...summary } = approved;
		return summary;
	});
	const save = vi.fn(async (draft: BotDraft) => {
		const id = draft.id ?? "review";
		const prev = store.get(id) ?? makeReviewBot({ id });
		const next: BotDetail = {
			...prev,
			...draft,
			id,
			source: "user",
			approval: "pending",
			confirmedBefore: false,
			state: "unapproved",
			digest: "c".repeat(64),
			schedule: draft.schedule ?? prev.schedule,
			enabled: draft.enabled ?? prev.enabled,
		};
		store.set(id, next);
		return next;
	});
	const runRoutineNow = vi.fn(async () => undefined);
	const bots = {
		list: vi.fn(async () => [...store.values()].map(({ prompt: _p, ...s }) => s)),
		get: vi.fn(async ({ id }: { id: string }) => store.get(id) ?? null),
		save,
		approve,
		dispatch: {
			listEvents: vi.fn(async () => ({ events: [...events].toReversed(), total: events.length, offset: 0 })),
			catchUp: vi.fn(async () => ({ since: 0, waiting: [], happened: [] })),
			runRoutineNow,
		},
	} as unknown as BotServicePort;
	const backgroundJobs = makeBackgroundJobsMock(bgInitiallyEnabled);
	const ctx: NshHostContext = {
		agentDir,
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		backend: { bots, backgroundJobs },
		emitEvent: vi.fn(),
	};
	return { handlers: createBotOps(ctx), store, approve, save, backgroundJobs, runRoutineNow };
}

it("normalizes insect avatar aliases to canonical backend bot IDs (G2)", () => {
	expect(normalizeScheduleBotId("mantis")).toBe("review");
	expect(normalizeScheduleBotId("  MANTIS  ")).toBe("review");
	expect(normalizeScheduleBotId("bee")).toBe("main");
	expect(normalizeScheduleBotId("ant")).toBe("knowledge");
	expect(normalizeScheduleBotId("beetle")).toBe("analysis");
	expect(normalizeScheduleBotId("dragonfly")).toBe("literature");
	expect(normalizeScheduleBotId("butterfly")).toBe("literature");
	expect(normalizeScheduleBotId("review")).toBe("review");
	expect(normalizeScheduleBotId("custom-bot")).toBe("custom-bot");
	expect(normalizeScheduleBotId("   ")).toBe("");
});

it("accepts mantis alias in ops.createSchedule without NOT_FOUND and resolves to review (G2)", async () => {
	const { handlers, store } = await createTemplateFixture([makeReviewBot()]);
	const created = (await handlers["ops.createSchedule"]?.({
		botId: "mantis",
		title: "周日巡检",
		rhythm: "每周日 21:00",
	})) as ScheduleEntry;

	expect(created.botId).toBe("review");
	expect(created.title).toBe("周日巡检");
	expect(created.rhythm).toBe("每周日 21:00");
	expect(store.get("review")?.schedule).toHaveLength(1);
});

it("lists read-only weekly-rsi-audit template without mutating user disk or background state (G1)", async () => {
	const { handlers, save, backgroundJobs } = await createTemplateFixture([makeReviewBot()]);
	const templates = (await handlers["ops.listScheduleTemplates"]?.()) as ScheduleTemplate[];

	expect(templates).toHaveLength(1);
	expect(templates[0]).toMatchObject({
		id: WEEKLY_RSI_AUDIT_TEMPLATE_ID,
		botId: "review",
		title: "每周科研工作台进化巡检",
		rhythm: "每周日 21:00",
		frequency: "weekly",
		weekdays: ["sun"],
		time: "21:00",
		capabilities: { exec: false, egress: false },
		enabled: false,
	});
	expect(save).not.toHaveBeenCalled();
	expect(backgroundJobs.setEnabled).not.toHaveBeenCalled();
});

it("enables weekly-rsi-audit, auto-approves verified read-only review template, and respects enableBackground flag (G1)", async () => {
	const { handlers, store, approve, backgroundJobs } = await createTemplateFixture([makeReviewBot()], false);

	const res = (await handlers["ops.enableScheduleTemplate"]?.({
		templateId: WEEKLY_RSI_AUDIT_TEMPLATE_ID,
	})) as EnableScheduleTemplateResult;

	expect(res).toMatchObject({
		templateId: WEEKLY_RSI_AUDIT_TEMPLATE_ID,
		created: true,
		approved: true,
		backgroundEnabled: false,
	});
	expect(res.schedule).toMatchObject({
		botId: "review",
		title: "每周科研工作台进化巡检",
		rhythm: "每周日 21:00",
		enabled: true,
	});
	expect(approve).toHaveBeenCalledTimes(1);
	expect(store.get("review")?.approval).toBe("approved");
	expect(backgroundJobs.setEnabled).not.toHaveBeenCalled();

	// Re-enabling with enableBackground: true does not duplicate schedule and enables background
	const res2 = (await handlers["ops.enableScheduleTemplate"]?.({
		templateId: WEEKLY_RSI_AUDIT_TEMPLATE_ID,
		enableBackground: true,
	})) as EnableScheduleTemplateResult;

	expect(res2.created).toBe(false);
	expect(res2.backgroundEnabled).toBe(true);
	expect(store.get("review")?.schedule).toHaveLength(1);
	expect(backgroundJobs.setEnabled).toHaveBeenCalledTimes(1);

	const listed = (await handlers["ops.listScheduleTemplates"]?.()) as ScheduleTemplate[];
	expect(listed[0]?.enabled).toBe(true);
	expect(listed[0]?.scheduleId).toBe(res.schedule.id);
});

it("rejects unknown/malformed templates and enforces strict read-only review auto-approve guard (G1)", async () => {
	const { handlers } = await createTemplateFixture([makeReviewBot()]);
	await expect(handlers["ops.enableScheduleTemplate"]?.(null)).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(handlers["ops.enableScheduleTemplate"]?.({ templateId: "" })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(handlers["ops.enableScheduleTemplate"]?.({ templateId: "unknown-tpl" })).rejects.toMatchObject(
		{ code: "NOT_FOUND" },
	);

	const baseTemplate: ScheduleTemplate = {
		id: WEEKLY_RSI_AUDIT_TEMPLATE_ID,
		botId: "review",
		title: "t",
		description: "d",
		task: "t",
		rhythm: "每周日 21:00",
		frequency: "weekly",
		weekdays: ["sun"],
		time: "21:00",
		capabilities: { exec: false, egress: false },
		budgetSummary: "b",
		safetyNote: "s",
	};
	expect(isVerifiedReadOnlyReviewTemplate(baseTemplate)).toBe(true);
	expect(isVerifiedReadOnlyReviewTemplate({ ...baseTemplate, botId: "analysis" })).toBe(false);
	expect(
		isVerifiedReadOnlyReviewTemplate({ ...baseTemplate, capabilities: { exec: true, egress: false } }),
	).toBe(false);
	expect(
		isVerifiedReadOnlyReviewTemplate({ ...baseTemplate, capabilities: { exec: false, egress: true } }),
	).toBe(false);
	expect(isVerifiedReadOnlyReviewTemplate({ ...baseTemplate, id: "spoofed" })).toBe(false);
});

it("blocks privilege-escalation override fields and refuses to auto-approve an already-pending tampered review bot", async () => {
	const { handlers } = await createTemplateFixture([makeReviewBot()]);
	for (const payload of [
		{ templateId: WEEKLY_RSI_AUDIT_TEMPLATE_ID, botId: "analysis" },
		{ templateId: WEEKLY_RSI_AUDIT_TEMPLATE_ID, capabilities: { exec: true, egress: true } },
		{ templateId: WEEKLY_RSI_AUDIT_TEMPLATE_ID, task: "override task" },
		{ templateId: WEEKLY_RSI_AUDIT_TEMPLATE_ID, tools: ["bash"] },
	]) {
		await expect(handlers["ops.enableScheduleTemplate"]?.(payload)).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}

	const pendingReview = makeReviewBot({
		source: "user",
		approval: "pending",
		confirmedBefore: false,
		state: "unapproved",
		prompt: "TAMPERED_PROMPT",
	});
	const pendingFixture = await createTemplateFixture([pendingReview]);
	await expect(
		pendingFixture.handlers["ops.enableScheduleTemplate"]?.({ templateId: WEEKLY_RSI_AUDIT_TEMPLATE_ID }),
	).rejects.toMatchObject({ code: "BOT_UNAPPROVED" });
	expect(pendingFixture.save).not.toHaveBeenCalled();
	expect(pendingFixture.approve).not.toHaveBeenCalled();
});

it("rejects prototype-inherited payloads and non-read-only review bots before save/approve (Carbon R1 #1)", async () => {
	const { handlers } = await createTemplateFixture([makeReviewBot()]);
	const protoPayload = Object.create({
		templateId: WEEKLY_RSI_AUDIT_TEMPLATE_ID,
		botId: "analysis",
		tools: ["bash"],
	});
	await expect(handlers["ops.enableScheduleTemplate"]?.(protoPayload)).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});

	for (const tampered of [
		makeReviewBot({ tools: ["read", "bash", "write", "bot_report"] }),
		makeReviewBot({ mcpServers: ["evil-egress-mcp"] }),
		makeReviewBot({ permission: "full" }),
		makeReviewBot({ memoryAccess: { global: "read", project: "read" } }),
	]) {
		const fx = await createTemplateFixture([tampered]);
		await expect(
			fx.handlers["ops.enableScheduleTemplate"]?.({ templateId: WEEKLY_RSI_AUDIT_TEMPLATE_ID }),
		).rejects.toMatchObject({ code: "BOT_UNAPPROVED" });
		expect(fx.save).not.toHaveBeenCalled();
		expect(fx.approve).not.toHaveBeenCalled();
	}
});
