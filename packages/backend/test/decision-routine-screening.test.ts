import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DECISION_QUESTIONS, ROUTINE_RUN_MIN_SCORE } from "../src/decisions/questions";
import { createRoutineScreen, type RoutineScreen } from "../src/decisions/routine-screening";
import { type DispatchHost, HostDispatcher } from "../src/dispatch/dispatcher";
import { DispatchStore, type NewTask } from "../src/dispatch/store";
import { answeringPoint, failingPoint, SEVEN_FAILURES, wire } from "./decision-landing-cases";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

const ROUTINE = { botName: "literature", routineName: "new papers", goal: "Find new zebrafish heart papers" };
const scoring =
	(score: number, confidence = 0.92) =>
	() => ({ worth: wire("score", score, confidence) });

describe("routine screening landing", () => {
	it("registers a worth score whose fallback runs as scheduled", () => {
		expect(DECISION_QUESTIONS["routine-screening.v1"].fallback({})).toEqual({ worth: 1 });
		expect(DECISION_QUESTIONS["routine-screening.v1"].egress).toEqual({ bot: 64, routine: 80, goal: 400 });
	});

	it("feature off: runs, nothing recorded, no request (the base)", async () => {
		const { point, fake } = await failingPoint("disabled", closers);
		expect(await createRoutineScreen(point)(ROUTINE)).toEqual({
			run: true,
			decision: { score: null, threshold: null },
		});
		expect(fake.requests).toHaveLength(0);
	});

	it.each(SEVEN_FAILURES.filter((failure) => failure !== "disabled"))(
		"%s: runs as scheduled and records why",
		async (failure) => {
			const { point, fake } = await failingPoint(failure, closers);
			const screened = await createRoutineScreen(point)(ROUTINE);
			expect(screened).toEqual({
				run: true,
				decision: { score: null, threshold: null },
				screening: {
					source: "fallback",
					engine: "hosted-jev",
					threshold: ROUTINE_RUN_MIN_SCORE,
					skipped: false,
					fallbackReason: failure,
				},
				reason: `screening-fallback: decision model unavailable (${failure}); ran as scheduled`,
			});
			if (failure === "no-key") expect(fake.requests).toHaveLength(0);
		},
	);

	it("a low score holds the run back with the score and threshold; a high score runs", async () => {
		const low = await answeringPoint(scoring(0.1), closers);
		expect(await createRoutineScreen(low.point)(ROUTINE)).toEqual({
			run: false,
			decision: { score: 0.1, threshold: ROUTINE_RUN_MIN_SCORE },
			screening: {
				source: "model",
				engine: "hosted-jev",
				score: 0.1,
				threshold: ROUTINE_RUN_MIN_SCORE,
				confidence: 0.92,
				skipped: true,
			},
			reason: `screened-out: the decision model scored this run 0.10, below the threshold ${ROUTINE_RUN_MIN_SCORE}`,
		});
		expect(low.fake.requests[0]?.body.state).toEqual({
			bot: "literature",
			routine: "new papers",
			goal: "Find new zebrafish heart papers",
		});
		const high = await answeringPoint(scoring(0.9), closers);
		expect(await createRoutineScreen(high.point)(ROUTINE)).toEqual({
			run: true,
			decision: { score: 0.9, threshold: ROUTINE_RUN_MIN_SCORE },
			screening: {
				source: "model",
				engine: "hosted-jev",
				score: 0.9,
				threshold: ROUTINE_RUN_MIN_SCORE,
				confidence: 0.92,
				skipped: false,
			},
		});
	});
});

function bot(id: string): DispatchBotDescriptor {
	return {
		id,
		name: id,
		enabled: true,
		bundled: true,
		bundledVerified: true,
		idDerived: false,
		sourcePath: `/defs/${id}.md`,
		sha256: "d".repeat(64),
	};
}

async function dispatcherWith(screen: RoutineScreen | undefined) {
	const root = await mkdtemp(join(tmpdir(), "drone-screen-"));
	await mkdir(join(root, "agent"));
	const run = vi.fn(async () => ({ exitCode: 0, handoff: null }));
	const host: DispatchHost = {
		findBot: async (id) => bot(id),
		isConfirmed: () => true,
		background: async () => ({ enabled: true, exhausted: false }),
		recordUsage: async () => undefined,
		projectTrusted: () => true,
		dailyDir: join(root, "daily"),
		run,
		...(screen ? { screen } : {}),
	};
	const store = new DispatchStore(join(root, "agent"));
	const dispatcher = new HostDispatcher(store, host);
	closers.push(async () => {
		dispatcher.stop();
		await new Promise((resolve) => setTimeout(resolve, 20));
		await rm(root, { recursive: true, force: true });
	});
	const deliver = async (task: NewTask) => {
		await dispatcher.apply((txn) => txn.receive(task));
		await dispatcher.pump();
		await vi.waitFor(async () =>
			expect((await store.read()).tasks.every((t) => t.state !== "started" && t.state !== "pending")).toBe(
				true,
			),
		);
		return store.read();
	};
	return { deliver, run };
}

const routineTask = (n: number): NewTask => ({
	key: `schedule:r1@${n}`,
	source: "schedule",
	triggerId: `r1@${n}`,
	botId: "literature",
	botName: "literature",
	goal: "Find new papers",
	routineName: "new papers",
	project: null,
});

describe("dispatcher seam", () => {
	it("a screened-out routine is skipped, and the log row carries the score and threshold", async () => {
		const low = await answeringPoint(scoring(0.1), closers);
		const { deliver, run } = await dispatcherWith(createRoutineScreen(low.point));
		const state = await deliver(routineTask(1));
		expect(run).not.toHaveBeenCalled();
		expect(state.tasks[0]).toMatchObject({ state: "skipped" });
		expect(state.tasks[0]).not.toHaveProperty("decision");
		const skipped = state.events.find((event) => event.kind === "skipped");
		expect(skipped?.decision).toEqual({ score: 0.1, threshold: ROUTINE_RUN_MIN_SCORE });
		expect(skipped?.reason).toMatch(/^screened-out: /);
	});

	it("a passing or failing screen starts the run; the started row records the score or the reason", async () => {
		const high = await answeringPoint(scoring(0.9), closers);
		const passing = await dispatcherWith(createRoutineScreen(high.point));
		const passed = await passing.deliver(routineTask(2));
		expect(passing.run).toHaveBeenCalledTimes(1);
		expect(passed.events.find((event) => event.kind === "started")?.decision).toEqual({
			score: 0.9,
			threshold: ROUTINE_RUN_MIN_SCORE,
		});
		const broken = await failingPoint("http-error", closers);
		const failing = await dispatcherWith(createRoutineScreen(broken.point));
		const ran = await failing.deliver(routineTask(3));
		expect(failing.run).toHaveBeenCalledTimes(1);
		const started = ran.events.find((event) => event.kind === "started");
		expect(started?.decision).toEqual({ score: null, threshold: null });
		expect(started?.reason).toBe(
			"screening-fallback: decision model unavailable (http-error); ran as scheduled",
		);
	});

	it("channel messages are never screened", async () => {
		const screen = vi.fn<RoutineScreen>(async () => ({ run: false, decision: { score: 0, threshold: 1 } }));
		const { deliver, run } = await dispatcherWith(screen);
		await deliver({ ...routineTask(4), key: "channel:t#1:literature", source: "channel", triggerId: "t#1" });
		expect(screen).not.toHaveBeenCalled();
		expect(run).toHaveBeenCalledTimes(1);
	});
});
