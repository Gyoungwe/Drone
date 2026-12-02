import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotScheduleEntry } from "@drone/shared";
import { Cron } from "croner";
import { afterEach, expect, it, vi } from "vitest";
import type { BotEntry } from "../src/bots/catalog";
import { type DispatchHost, HostDispatcher } from "../src/dispatch/dispatcher";
import { type RoutineBot, RoutineClock } from "../src/dispatch/intake";
import { dueBetween, nextDue, planRoutine, routineIds, routinePattern } from "../src/dispatch/routines";
import { DispatchStore } from "../src/dispatch/store";

// T663 acceptance 7: every due time comes from croner (three frequencies and both DST edges), missed
// runs while the app was closed are logged once and not replayed (catch-up runs only the latest),
// the same due time starts once, and the power-resume check runs immediately.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SH = "Asia/Shanghai";
const NY = "America/New_York";
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());
const daily = (time: string, extra: Partial<BotScheduleEntry> = {}): BotScheduleEntry => ({
	name: "morning",
	task: "Scan new preprints",
	frequency: "daily",
	time,
	enabled: true,
	...extra,
});

function croner(pattern: string, timezone: string, from: string, n: number) {
	return new Cron(pattern, { timezone, paused: true })
		.nextRuns(n, new Date(from))
		.map((d) => d.toISOString());
}
function ours(entry: BotScheduleEntry, timezone: string, from: string, n: number) {
	const out: string[] = [];
	let at = Date.parse(from);
	for (let i = 0; i < n; i++) {
		const next = nextDue(entry, at, timezone);
		if (next === undefined) break;
		out.push(new Date(next).toISOString());
		at = next;
	}
	return out;
}

it.each([
	["daily 07:30", daily("07:30"), "30 7 * * *"],
	[
		"weekly mon,wed 09:00",
		{ ...daily("09:00"), frequency: "weekly", weekdays: ["wed", "mon"] } as BotScheduleEntry,
		"0 9 * * 1,3",
	],
	[
		"every 4 hours from 01:15",
		{ ...daily("01:15"), frequency: "hourly", everyHours: 4 } as BotScheduleEntry,
		"15 1-23/4 * * *",
	],
])("%s: next due times equal croner's", (_label, entry, pattern) => {
	expect(routinePattern(entry)).toBe(pattern);
	const from = "2026-11-30T00:00:00.000Z";
	expect(ours(entry, SH, from, 7)).toEqual(croner(pattern, SH, from, 7));
	expect(ours(entry, SH, from, 3)[0]).toBe(
		{ "30 7 * * *": "2026-11-30T23:30:00.000Z", "0 9 * * 1,3": "2026-11-30T01:00:00.000Z" }[pattern] ??
			"2026-11-30T01:15:00.000Z",
	);
});

it("every N hours keeps a true N-hour rhythm across midnight", () => {
	const entry = { ...daily("22:00"), frequency: "hourly", everyHours: 8 } as BotScheduleEntry;
	expect(routinePattern(entry)).toBe("0 6-23/8 * * *");
	expect(ours(entry, SH, "2026-11-30T00:00:00.000Z", 4)).toEqual([
		"2026-11-30T06:00:00.000Z",
		"2026-11-30T14:00:00.000Z",
		"2026-11-30T22:00:00.000Z",
		"2026-12-01T06:00:00.000Z",
	]);
});

it("spring forward: a 02:30 daily routine runs once at 03:00 on the skipped day", () => {
	const due = dueBetween(
		daily("02:30"),
		Date.parse("2026-03-07T12:00:00Z"),
		Date.parse("2026-03-10T12:00:00Z"),
		NY,
	);
	expect(due.map(iso)).toEqual([
		"2026-03-08T07:00:00.000Z",
		"2026-03-09T06:30:00.000Z",
		"2026-03-10T06:30:00.000Z",
	]);
});

it("fall back: a 01:30 daily routine runs once on the repeated day", () => {
	const due = dueBetween(
		daily("01:30"),
		Date.parse("2026-10-31T12:00:00Z"),
		Date.parse("2026-11-02T12:00:00Z"),
		NY,
	);
	expect(due.map(iso)).toEqual(["2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z"]);
});

it("plans: first sight starts now, on-time fires, three skipped due times are one missed entry", () => {
	const entry = { ...daily("00:00"), frequency: "hourly", everyHours: 1 } as BotScheduleEntry;
	const start = Date.parse("2026-11-30T00:00:30Z");
	expect(planRoutine(entry, undefined, start, "UTC")).toEqual({ cursor: start });
	const onTime = Date.parse("2026-11-30T01:00:10Z");
	expect(planRoutine(entry, start, onTime, "UTC")).toEqual({
		cursor: Date.parse("2026-11-30T01:00:00Z"),
		fire: Date.parse("2026-11-30T01:00:00Z"),
	});
	const jumped = Date.parse("2026-11-30T04:30:00Z");
	expect(planRoutine(entry, Date.parse("2026-11-30T01:00:00Z"), jumped, "UTC")).toEqual({
		cursor: Date.parse("2026-11-30T04:00:00Z"),
		missed: { count: 3, latest: Date.parse("2026-11-30T04:00:00Z") },
	});
	expect(planRoutine({ ...entry, catchUp: true }, Date.parse("2026-11-30T01:00:00Z"), jumped, "UTC")).toEqual(
		{
			cursor: Date.parse("2026-11-30T04:00:00Z"),
			fire: Date.parse("2026-11-30T04:00:00Z"),
			missed: { count: 3, latest: Date.parse("2026-11-30T04:00:00Z") },
		},
	);
});

async function clockSetup(schedule: BotScheduleEntry[]) {
	const root = await mkdtemp(join(tmpdir(), "drone-routines-"));
	await mkdir(join(root, "agent"));
	const now = { value: Date.parse("2026-11-30T00:00:30Z") };
	const runs: string[] = [];
	const bot: BotEntry = {
		name: "literature",
		description: "",
		tools: ["read"],
		systemPrompt: "",
		source: "builtin",
		bot: {
			id: "literature",
			state: "ready",
			issues: [],
			approval: "builtin",
			confirmedBefore: false,
			main: false,
			overridesBuiltin: false,
		},
	};
	const host: DispatchHost = {
		findBot: async () => bot,
		isConfirmed: () => true,
		background: async () => ({ enabled: true, exhausted: false }),
		recordUsage: async () => undefined,
		projectTrusted: () => true,
		dailyDir: join(root, "daily"),
		run: async (input) => {
			runs.push(input.trigger.triggerId);
			return { exitCode: 0, handoff: null };
		},
	};
	const store = new DispatchStore(join(root, "agent"), () => now.value);
	const dispatcher = new HostDispatcher(store, host);
	const bots: RoutineBot[] = [{ botId: "literature", botName: "literature", schedule }];
	const clock = new RoutineClock(dispatcher, async () => bots, { now: () => now.value, timezone: "UTC" });
	cleanups.push(async () => {
		clock.stop();
		dispatcher.stop();
		await rm(root, { recursive: true, force: true });
	});
	const idle = async () => {
		await vi.waitFor(async () =>
			expect(
				(await store.read()).tasks.every((task) => task.state !== "started" && task.state !== "pending"),
			).toBe(true),
		);
		return store.read();
	};
	return { now, runs, store, dispatcher, clock, idle };
}

const hourly = { ...daily("00:00"), frequency: "hourly", everyHours: 1 } as BotScheduleEntry;

it("a clock that skips three due times logs one 'missed 3' and runs nothing by default", async () => {
	const { now, runs, clock, idle } = await clockSetup([hourly]);
	await clock.check();
	now.value = Date.parse("2026-11-30T03:30:00Z");
	await clock.check();
	const state = await idle();
	expect(runs).toEqual([]);
	const missed = state.events.filter((event) => event.kind === "missed");
	expect(missed).toHaveLength(1);
	expect(missed[0]).toMatchObject({
		missedCount: 3,
		routineName: "morning",
		taskId: null,
		source: "schedule",
	});
});

it("with catch-up on, only the latest missed due time runs", async () => {
	const { now, runs, clock, idle } = await clockSetup([{ ...hourly, catchUp: true }]);
	await clock.check();
	now.value = Date.parse("2026-11-30T03:30:00Z");
	await clock.check();
	const state = await idle();
	const [id] = routineIds("literature", [hourly]);
	expect(runs).toEqual([`${id}@2026-11-30T03:00:00.000Z`]);
	expect(state.events.filter((event) => event.kind === "missed")[0]?.missedCount).toBe(3);
});

it("the same due time starts once, and an on-time check fires it", async () => {
	const { now, runs, clock, dispatcher, idle } = await clockSetup([hourly]);
	await clock.check();
	now.value = Date.parse("2026-11-30T01:00:05Z");
	await clock.check();
	await clock.check();
	await idle();
	// A second delivery of that exact due time (e.g. two checks racing a restart) is ignored by its key.
	const [id] = routineIds("literature", [hourly]);
	await dispatcher.apply((txn) =>
		txn.receive({
			key: `schedule:${id}@${Date.parse("2026-11-30T01:00:00Z")}`,
			source: "schedule",
			triggerId: "dup",
			botId: "literature",
			botName: "literature",
			goal: "x",
			project: null,
		}),
	);
	await dispatcher.pump();
	await idle();
	expect(runs).toEqual([`${id}@2026-11-30T01:00:00.000Z`]);
});

it("the power-resume check runs at once and finds the due time that passed during sleep", async () => {
	const { now, runs, clock, idle } = await clockSetup([hourly]);
	await clock.start();
	now.value = Date.parse("2026-11-30T01:02:00Z"); // woke two minutes after the due time
	await clock.check();
	await idle();
	expect(runs).toHaveLength(1);
});

it("monthly: day d at time each month; months without that day are skipped (Feb has no 31st)", () => {
	const monthly = daily("09:30", { frequency: "monthly", monthDay: 31 });
	expect(routinePattern(monthly)).toBe("30 9 31 * *");
	const runs = dueBetween(
		monthly,
		Date.parse("2027-01-01T00:00:00Z"),
		Date.parse("2027-05-01T00:00:00Z"),
		"UTC",
	);
	expect(runs.map(iso)).toEqual(["2027-01-31T09:30:00.000Z", "2027-03-31T09:30:00.000Z"]);
	const first = daily("08:00", { frequency: "monthly", monthDay: 1 });
	expect(iso(nextDue(first, Date.parse("2027-02-15T00:00:00Z"), SH))).toBe("2027-03-01T00:00:00.000Z");
});
