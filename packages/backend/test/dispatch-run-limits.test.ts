import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { BotEntry } from "../src/bots/catalog";
import { type DispatchHost, type DispatchRunInput, HostDispatcher } from "../src/dispatch/dispatcher";
import { DISPATCH_FILE, DispatchStore, type NewTask } from "../src/dispatch/store";
import { withNativeSubagentSlot } from "../src/tools/subagent/slots";

// T663 review: host-started work cannot hold a slot forever (time limit), and app exit aborts it
// without writing more; the next start marks it interrupted, as after a crash.

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const shipped = (id: string): BotEntry => ({
	name: id,
	description: "",
	tools: ["read"],
	systemPrompt: "",
	source: "builtin",
	path: `/defs/${id}.md`,
	bot: {
		id,
		state: "ready",
		issues: [],
		approval: "builtin",
		digest: "d".repeat(64),
		confirmedBefore: false,
		main: false,
		overridesBuiltin: false,
	},
});

async function setup() {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-dispatch-limits-"));
	cleanups.push(() => void rm(agentDir, { recursive: true, force: true }));
	const host: DispatchHost = {
		findBot: async (id) => shipped(id),
		isConfirmed: () => false,
		background: async () => ({ enabled: true, exhausted: false }),
		recordUsage: async () => undefined,
		projectTrusted: () => true,
		dailyDir: join(agentDir, "daily"),
		run: async () => ({ exitCode: 0 }),
	};
	return { agentDir, host };
}

const trigger = (botId: string, n = 1): NewTask => ({
	key: `channel:general#${n}:${botId}`,
	source: "channel",
	triggerId: `general#${n}`,
	botId,
	botName: botId,
	goal: `message ${n}`,
	topic: "general",
	project: null,
});

async function deliver(dispatcher: HostDispatcher, task: NewTask) {
	await dispatcher.apply((txn) => txn.receive(task));
	await dispatcher.pump();
}

/** A run that never ends on its own: it only stops when the dispatcher aborts it (time limit or app exit). */
function hungRun(started: string[]) {
	return (input: DispatchRunInput) =>
		withNativeSubagentSlot(input.cwd, input.signal, () => {
			started.push(input.trigger.triggerId);
			return new Promise<never>((_resolve, reject) =>
				input.signal.addEventListener("abort", () => reject(input.signal.reason)),
			);
		});
}

it("a stuck background run is stopped at the time limit, frees its slot, and the queued one starts", async () => {
	const { agentDir, host } = await setup();
	const started: string[] = [];
	const dispatcher = new HostDispatcher(new DispatchStore(agentDir), { ...host, run: hungRun(started) }, 100);
	cleanups.push(() => dispatcher.stop());
	await dispatcher.start();
	for (const n of [1, 2, 3]) await deliver(dispatcher, trigger("literature", n));
	expect((await new DispatchStore(agentDir).read()).tasks[2]?.state).toBe("queued");
	await vi.waitFor(() => expect(started).toEqual(["general#1", "general#2", "general#3"]), { interval: 20 });
	// The second timed-out run's reason is written after the third run starts; wait for it instead of
	// reading once (CI flake: [ 'run-timeout', undefined ]).
	await vi.waitFor(
		async () => {
			const state = await new DispatchStore(agentDir).read();
			expect(state.tasks.slice(0, 2).map((task) => task.reason?.split(":")[0])).toEqual([
				"run-timeout",
				"run-timeout",
			]);
		},
		{ interval: 20 },
	);
});

it("app exit aborts running background work and writes nothing more; the restart marks it interrupted", async () => {
	const { agentDir, host } = await setup();
	const started: string[] = [];
	const signals: AbortSignal[] = [];
	const store = new DispatchStore(agentDir);
	const dispatcher = new HostDispatcher(store, {
		...host,
		run: (input) => {
			signals.push(input.signal);
			return hungRun(started)(input);
		},
	});
	await dispatcher.start();
	await deliver(dispatcher, trigger("literature"));
	await vi.waitFor(() => expect(started).toEqual(["general#1"]), { interval: 5 });
	const before = await readFile(join(agentDir, "drone", DISPATCH_FILE), "utf8");
	dispatcher.stop();
	expect(signals[0]?.aborted).toBe(true);
	await dispatcher.idle();
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(await readFile(join(agentDir, "drone", DISPATCH_FILE), "utf8")).toBe(before);
	const restarted = new HostDispatcher(new DispatchStore(agentDir), host);
	cleanups.push(() => restarted.stop());
	await restarted.start();
	expect((await store.read()).tasks[0]?.state).toBe("interrupted");
	expect(started).toHaveLength(1);
});
