import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DISPATCH_EVENTS_MAX } from "@drone/shared";
import { afterEach, expect, it, vi } from "vitest";
import {
	type DispatchBotDescriptor,
	type DispatchHost,
	type DispatchRunInput,
	HostDispatcher,
} from "../src/dispatch/dispatcher";
import { DISPATCH_FILE, DispatchStore, type NewTask } from "../src/dispatch/store";
import {
	acquireNativeSubagentSlot,
	BACKGROUND_SLOT_LIMIT,
	withNativeSubagentSlot,
} from "../src/tools/subagent/slots";

// T663 acceptance 2–6 and 8 on the dispatcher with a fake host: idempotent delivery, the two crash
// points, confirmation that cannot be bypassed, the background slot reserve, the background switch
// and daily limit, no-project runs, and the append-only decision log.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

function entry(
	id: string,
	extra: { state?: string; enabled?: boolean } = {},
	source: "builtin" | "user" = "builtin",
): DispatchBotDescriptor {
	return {
		id,
		name: `${id}-name`,
		enabled: extra.enabled ?? true,
		bundled: source === "builtin",
		bundledVerified: source === "builtin",
		idDerived: false,
		sourcePath: `/defs/${id}.md`,
		sha256: "d".repeat(64),
		...(extra.state === "draft" ? { draft: true } : {}),
		...(extra.state === "invalid" ? { verificationError: "bot-invalid" } : {}),
	};
}

interface Gate {
	release: () => void;
	promise: Promise<void>;
}
function gate(): Gate {
	const box: { release: () => void } = { release: () => undefined };
	const promise = new Promise<void>((resolve) => {
		box.release = resolve;
	});
	return { release: () => box.release(), promise };
}

async function setup(options: { hold?: boolean } = {}) {
	const root = await mkdtemp(join(tmpdir(), "drone-dispatch-"));
	const agentDir = join(root, "agent");
	const dailyDir = join(root, "daily");
	await mkdir(agentDir);
	const bots = new Map<string, DispatchBotDescriptor>([
		["literature", entry("literature")],
		["analysis", entry("analysis")],
		["mine", entry("mine", { state: "unapproved" }, "user")],
		["sketch", entry("sketch", { state: "draft" })],
	]);
	const confirmed = new Set<string>();
	const status = { enabled: true, exhausted: false };
	const trusted = new Set<string>();
	const holds: Gate[] = [];
	const runs: DispatchRunInput[] = [];
	const host: DispatchHost = {
		findBot: async (id) => bots.get(id),
		isConfirmed: (bot) => confirmed.has(bot.id),
		background: async () => status,
		recordUsage: vi.fn(async () => undefined),
		projectTrusted: (dir) => trusted.has(dir),
		dailyDir,
		run: vi.fn(async (input: DispatchRunInput) => {
			runs.push(input);
			const hold = gate();
			holds.push(hold);
			// The real runner waits for a native slot the same way.
			return withNativeSubagentSlot(input.cwd, undefined, async () => {
				if (options.hold) await hold.promise;
				return {
					exitCode: 0,
					usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: { tokens: 3 } },
					handoff: null,
				};
			});
		}),
	};
	const store = new DispatchStore(agentDir);
	const dispatcher = new HostDispatcher(store, host);
	cleanups.push(async () => {
		for (const hold of holds) hold.release();
		dispatcher.stop();
		await new Promise((resolve) => setTimeout(resolve, 20));
		await rm(root, { recursive: true, force: true });
	});
	const settled = async () => {
		for (let i = 0; i < 50; i++) {
			await dispatcher.pump();
			await new Promise((resolve) => setTimeout(resolve, 5));
			const state = await store.read();
			if (!state.tasks.some((task) => task.state === "started")) return state;
		}
		return store.read();
	};
	return {
		root,
		agentDir,
		dailyDir,
		bots,
		confirmed,
		status,
		trusted,
		holds,
		runs,
		host,
		store,
		dispatcher,
		settled,
	};
}

const trigger = (botId: string, n = 1, extra: Partial<NewTask> = {}): NewTask => ({
	key: `channel:general#${n}:${botId}`,
	source: "channel",
	triggerId: `general#${n}`,
	botId,
	botName: botId,
	goal: `message ${n} for ${botId}`,
	topic: "general",
	project: null,
	...extra,
});

async function deliver(dispatcher: HostDispatcher, task: NewTask) {
	await dispatcher.apply((txn) => txn.receive(task));
	await dispatcher.pump();
}

it("delivering the same message twice starts one run (idempotency key)", async () => {
	const { dispatcher, runs, settled } = await setup();
	await deliver(dispatcher, trigger("literature"));
	await deliver(dispatcher, trigger("literature"));
	const state = await settled();
	expect(runs).toHaveLength(1);
	expect(state.tasks).toHaveLength(1);
	expect(state.events.filter((event) => event.kind === "received")).toHaveLength(1);
	expect(state.tasks[0]?.state).toBe("completed");
});

it("crash after the task row is stored but before work starts: the restart starts it", async () => {
	const { agentDir, host, store, runs } = await setup();
	await store.apply((txn) => txn.receive(trigger("literature")));
	expect(runs).toHaveLength(0);
	const restarted = new HostDispatcher(new DispatchStore(agentDir), host);
	cleanups.push(() => restarted.stop());
	await restarted.start();
	await vi.waitFor(async () => expect((await store.read()).tasks[0]?.state).toBe("completed"));
	expect(runs).toHaveLength(1);
});

it("crash after work started but before the result is written: the restart does not start it again", async () => {
	const { agentDir, host, dispatcher, store, runs } = await setup({ hold: true });
	await deliver(dispatcher, trigger("literature"));
	await vi.waitFor(() => expect(runs).toHaveLength(1));
	expect((await store.read()).tasks[0]?.state).toBe("started");
	dispatcher.stop(); // the process dies here: no completion is ever written
	const restarted = new HostDispatcher(new DispatchStore(agentDir), host);
	cleanups.push(() => restarted.stop());
	await restarted.start();
	await restarted.pump();
	const state = await store.read();
	expect(runs).toHaveLength(1);
	expect(state.tasks[0]?.state).toBe("interrupted");
	expect(state.events.at(-1)).toMatchObject({
		kind: "interrupted",
		reason: expect.stringMatching(/^app-restarted/),
	});
});

it("an unconfirmed user bot waits for the user: no run, no prompt; it starts only after confirmation", async () => {
	const { dispatcher, confirmed, runs, store, settled } = await setup();
	await deliver(dispatcher, trigger("mine"));
	await deliver(dispatcher, trigger("mine", 2));
	let state = await store.read();
	expect(runs).toHaveLength(0);
	expect(state.tasks.map((task) => task.state)).toEqual(["awaiting-confirmation", "awaiting-confirmation"]);
	expect(state.events.filter((event) => event.kind === "awaiting-confirmation")).toHaveLength(2);
	// Re-checking without a confirmation changes nothing and writes no second waiting row.
	await dispatcher.pump();
	expect((await store.read()).events.filter((event) => event.kind === "awaiting-confirmation")).toHaveLength(
		2,
	);
	confirmed.add("mine");
	state = await settled();
	expect(runs).toHaveLength(2);
	expect(state.tasks.map((task) => task.state)).toEqual(["completed", "completed"]);
});

it("a draft bot and an unknown bot are rejected with a reason; nothing runs", async () => {
	const { dispatcher, runs, store } = await setup();
	await deliver(dispatcher, trigger("sketch"));
	await deliver(dispatcher, trigger("nobody"));
	const state = await store.read();
	expect(runs).toHaveLength(0);
	expect(state.tasks.map((task) => [task.state, task.reason?.split(":")[0]])).toEqual([
		["rejected", "bot-draft"],
		["rejected", "bot-not-found"],
	]);
});

it("background work takes at most N-1 slots, queues the rest in order, and the user still gets a slot", async () => {
	const { dispatcher, runs, store, holds, root } = await setup({ hold: true });
	for (const n of [1, 2, 3, 4]) await deliver(dispatcher, trigger("literature", n));
	await vi.waitFor(() => expect(runs).toHaveLength(BACKGROUND_SLOT_LIMIT));
	let state = await store.read();
	expect(state.tasks.map((task) => task.state)).toEqual(["started", "started", "queued", "queued"]);
	expect(state.events.filter((event) => event.kind === "queued")).toHaveLength(2);
	// The user's own work gets the reserved slot at once, without interrupting background runs.
	const userProject = join(root, "user-project");
	await mkdir(userProject);
	const release = await acquireNativeSubagentSlot(userProject, undefined);
	expect((await store.read()).tasks.filter((task) => task.state === "started")).toHaveLength(2);
	release();
	// Free one background slot: the earliest queued task starts next.
	holds[0]?.release();
	await vi.waitFor(async () => expect((await store.read()).tasks[2]?.state).toBe("started"));
	state = await store.read();
	expect(state.tasks.map((task) => task.state)).toEqual(["completed", "started", "started", "queued"]);
	expect(runs.map((run) => run.trigger.triggerId)).toEqual(["general#1", "general#2", "general#3"]);
});

it("a queued background task starts when the user's own work frees a slot", async () => {
	const { dispatcher, runs, store, root } = await setup();
	await dispatcher.start();
	const userProject = join(root, "user-busy");
	await mkdir(userProject);
	const releases = [
		await acquireNativeSubagentSlot(userProject, undefined),
		await acquireNativeSubagentSlot(userProject, undefined),
		await acquireNativeSubagentSlot(userProject, undefined),
	];
	await deliver(dispatcher, trigger("literature", 1));
	expect((await store.read()).tasks.map((task) => task.state)).toEqual(["queued"]);
	expect(runs).toHaveLength(0);
	releases[0]?.();
	await vi.waitFor(async () => expect((await store.read()).tasks[0]?.state).toBe("completed"));
	for (const release of releases.slice(1)) release();
	expect(runs).toHaveLength(1);
});

it("the background switch and the daily limit each skip the work with a reason", async () => {
	const { dispatcher, status, runs, store } = await setup();
	status.enabled = false;
	await deliver(dispatcher, trigger("literature", 1));
	status.enabled = true;
	status.exhausted = true;
	await deliver(dispatcher, trigger("literature", 2));
	const state = await store.read();
	expect(runs).toHaveLength(0);
	expect(
		state.events.filter((event) => event.kind === "skipped").map((event) => event.reason?.split(":")[0]),
	).toEqual(["background-off", "daily-limit-reached"]);
});

it("runs without a project in the daily space and never creates .pi there; an untrusted project is skipped", async () => {
	const { dispatcher, runs, store, dailyDir, root, settled } = await setup();
	await deliver(dispatcher, trigger("literature"));
	await settled();
	expect(runs[0]).toMatchObject({ cwd: dailyDir, noProject: true });
	expect(runs[0]?.trigger).toMatchObject({ by: "host", source: "channel", triggerId: "general#1" });
	expect(runs[0]?.prompt).toBe("message 1 for literature");
	await expect(readFile(join(dailyDir, ".pi"))).rejects.toMatchObject({ code: "ENOENT" });
	const project = join(root, "untrusted");
	await mkdir(project);
	await deliver(dispatcher, trigger("literature", 2, { project, source: "schedule", key: "schedule:x@1" }));
	await deliver(dispatcher, trigger("literature", 3, { project: join(root, "gone"), key: "schedule:x@2" }));
	const state = await store.read();
	expect(runs).toHaveLength(1);
	expect(state.tasks.slice(1).map((task) => task.reason?.split(":")[0])).toEqual([
		"project-untrusted",
		"project-missing",
	]);
});

it("logs every decision with full fields, newest first in pages, and only appends", async () => {
	const { dispatcher, agentDir, settled } = await setup();
	await deliver(dispatcher, trigger("literature", 1));
	await deliver(dispatcher, trigger("mine", 2));
	await deliver(dispatcher, trigger("sketch", 3));
	const before = await settled();
	for (const event of before.events) {
		expect(event).toMatchObject({
			seq: expect.any(Number),
			at: expect.any(Number),
			botId: expect.any(String),
			source: "channel",
			triggerId: expect.any(String),
			decision: { score: null, threshold: null },
		});
	}
	expect(before.events.map((event) => event.seq)).toEqual(before.events.map((_, i) => i + 1));
	const snapshot = JSON.stringify(before.events);
	await deliver(dispatcher, trigger("literature", 4));
	const after = await settled();
	expect(JSON.stringify(after.events.slice(0, before.events.length))).toBe(snapshot);
	const raw = JSON.parse(await readFile(join(agentDir, "drone", DISPATCH_FILE), "utf8"));
	expect(raw.events.length).toBe(after.events.length);
});

it("each outcome has its own row with the fields the UI needs (completed, queued, awaiting, skipped, rejected)", async () => {
	const { dispatcher, status, holds, store, settled } = await setup({ hold: true });
	// Switching background jobs off skips every open task at its next decision, so this one goes first.
	status.enabled = false;
	await deliver(dispatcher, trigger("analysis", 6));
	status.enabled = true;
	for (const n of [1, 2, 3]) await deliver(dispatcher, trigger("literature", n));
	await deliver(dispatcher, trigger("mine", 4));
	await deliver(dispatcher, trigger("sketch", 5));
	await vi.waitFor(() => expect(holds).toHaveLength(2));
	holds[0]?.release();
	await vi.waitFor(() => expect(holds).toHaveLength(3));
	for (const hold of holds) hold.release();
	const state = await settled();
	const row = (kind: string) => state.events.find((event) => event.kind === kind);
	const common = {
		taskId: expect.any(String),
		botId: expect.any(String),
		botName: expect.any(String),
		source: "channel",
		triggerId: expect.stringMatching(/^general#\d$/),
		goal: expect.stringMatching(/^message \d/),
		project: null,
		decision: { score: null, threshold: null },
	};
	expect(row("completed")).toMatchObject(common);
	for (const [kind, reason] of [
		["queued", "slots-busy"],
		["awaiting-confirmation", "needs-confirmation"],
		["skipped", "background-off"],
		["rejected", "bot-draft"],
	] as const)
		expect(row(kind), kind).toMatchObject({
			...common,
			reason: expect.stringMatching(new RegExp(`^${reason}:`)),
		});
	expect((await store.read()).tasks.find((task) => task.botId === "mine")?.state).toBe(
		"awaiting-confirmation",
	);
});

it("events are only appended; the one deletion path drops the oldest beyond DISPATCH_EVENTS_MAX", async () => {
	const { store } = await setup();
	const filler = { ...trigger("literature"), taskId: null, kind: "missed" as const, missedCount: 1 };
	const { key: _key, ...input } = filler;
	await store.apply((txn) => {
		for (let i = 0; i < DISPATCH_EVENTS_MAX + 5; i++) txn.event(input);
	});
	const state = await store.read();
	expect(DISPATCH_EVENTS_MAX).toBe(2000);
	expect(state.events).toHaveLength(DISPATCH_EVENTS_MAX);
	expect(state.events[0]?.seq).toBe(6);
	expect(state.events.at(-1)?.seq).toBe(DISPATCH_EVENTS_MAX + 5);
	// No other dispatch file touches the event list except by appending through the store.
	const dir = join(import.meta.dirname, "../src/dispatch");
	for (const name of await readdir(dir)) {
		const source = await readFile(join(dir, name), "utf8");
		const writes =
			source.match(/\.events\s*(=[^=]|\.(splice|pop|shift|unshift|sort|reverse|fill|copyWithin)\()/g) ?? [];
		expect(writes, name).toEqual(name === "store.ts" ? [".events.splice("] : []);
	}
});
