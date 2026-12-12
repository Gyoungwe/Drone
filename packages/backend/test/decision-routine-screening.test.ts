import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type DispatchBotDescriptor,
	type DispatchHost,
	HostDispatcher,
	type RoutineScreen,
} from "../src/dispatch/dispatcher";
import { DispatchStore, type NewTask } from "../src/dispatch/store";

const threshold = 0.5;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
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
		const { deliver, run } = await dispatcherWith(async () => ({
			run: false,
			decision: { score: 0.1, threshold },
			reason: "screened-out: low score",
		}));
		const state = await deliver(routineTask(1));
		expect(run).not.toHaveBeenCalled();
		expect(state.tasks[0]).toMatchObject({ state: "skipped" });
		expect(state.tasks[0]).not.toHaveProperty("decision");
		const skipped = state.events.find((event) => event.kind === "skipped");
		expect(skipped?.decision).toEqual({ score: 0.1, threshold });
		expect(skipped?.reason).toMatch(/^screened-out: /);
	});

	it("a passing or failing screen starts the run; the started row records the score or the reason", async () => {
		const passing = await dispatcherWith(async () => ({ run: true, decision: { score: 0.9, threshold } }));
		const passed = await passing.deliver(routineTask(2));
		expect(passing.run).toHaveBeenCalledTimes(1);
		expect(passed.events.find((event) => event.kind === "started")?.decision).toEqual({
			score: 0.9,
			threshold,
		});

		const failing = await dispatcherWith(async () => ({
			run: true,
			decision: { score: null, threshold: null },
			reason: "screening-fallback: decision model unavailable (http-error); ran as scheduled",
		}));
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
