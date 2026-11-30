import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PluginFileCapabilities } from "./file-capabilities";
import { indexWriterCount, type PluginFileIndexEntry, writeIndexWithinRoot } from "./file-index-capability";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function entry(id: string): PluginFileIndexEntry {
	return {
		artifactId: id,
		sourcePath: `runs/task/${id}/source.txt`,
		resultPath: `results/task/${id}/output.txt`,
		sha256: "a".repeat(64),
		bytes: 12,
		purpose: "custom-purpose",
	};
}

async function createFixture() {
	const directory = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "drone-index-concurrency-")));
	const data = join(directory, "data");
	const cache = join(directory, "cache");
	await fs.mkdir(join(data, "results"), { recursive: true });
	await fs.mkdir(cache);
	const grant = {
		handle: "data",
		kind: "files" as const,
		path: data,
		fileWrite: true as const,
		scope: { kind: "application" as const },
	};
	const call = (signal = new AbortController().signal) => ({
		scope: { kind: "application" } as const,
		signal,
		bootstrap: false,
	});
	const createWriter = async () => {
		const ports = await PluginFileCapabilities.create([grant], cache);
		return (entries: readonly PluginFileIndexEntry[], expectedHash: string | null, signal?: AbortSignal) =>
			ports.writeIndex({ root: "data", entries, expectedHash }, call(signal));
	};
	return { directory, data, call, createWriter };
}

const test = it.extend<{ fixture: Awaited<ReturnType<typeof createFixture>> }>({
	fixture: async ({ task: _task }, use) => {
		const fixture = await createFixture();
		try {
			await use(fixture);
		} finally {
			await fs.rm(fixture.directory, { recursive: true, force: true });
		}
	},
});

test.for(["create", "replace"] as const)(
	"serializes two activations for %s writes",
	async (mode, { fixture }) => {
		const first = await fixture.createWriter();
		const second = await fixture.createWriter();
		let expectedHash: string | null = null;
		if (mode === "replace") {
			const initial = `${JSON.stringify([entry("initial")], null, 2)}\n`;
			await fs.writeFile(join(fixture.data, "results/index.json"), initial);
			expectedHash = digest(initial);
		}
		const firstEntries = [entry("first")];
		const secondEntries = [entry("second")];
		const results = await Promise.allSettled([
			first(firstEntries, expectedHash),
			second(secondEntries, expectedHash),
		]);
		const winner = results.findIndex((result) => result.status === "fulfilled");
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		const rejected = results.find((result) => result.status === "rejected");
		if (rejected?.status !== "rejected") throw new Error("One serialized index write must reject");
		expect(rejected.reason).toMatchObject({
			message: "Plugin index version conflict; reread before writing",
		});
		expect(JSON.parse(await fs.readFile(join(fixture.data, "results/index.json"), "utf8"))).toEqual(
			winner === 0 ? firstEntries : secondEntries,
		);
		expect((await fs.readdir(join(fixture.data, "results"))).filter((name) => name.endsWith(".tmp"))).toEqual(
			[],
		);
		expect(indexWriterCount()).toBe(0);
	},
);

/** Resolves once a queued writer has registered its abort listener, i.e. it is waiting for its index turn. */
function abortListenerAdded(signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const add = signal.addEventListener.bind(signal);
		signal.addEventListener = (...args: Parameters<AbortSignal["addEventListener"]>) => {
			add(...args);
			if (args[0] === "abort") resolve();
		};
	});
}

/** Settles with the outcome if `promise` settles within the current microtask drain, otherwise "pending". */
function outcomeBeforeNextMacrotask(promise: Promise<unknown>): Promise<unknown> {
	const pending = new Promise((resolve) => setImmediate(() => resolve("pending")));
	return Promise.race([
		promise.then(
			() => "fulfilled",
			(error: unknown) => error,
		),
		pending,
	]);
}

async function holdActiveWrite(fixture: Awaited<ReturnType<typeof createFixture>>) {
	const root = {
		handle: "data",
		kind: "files",
		path: fixture.data,
		fileWrite: true,
		scope: { kind: "application" },
		identity: await fs.lstat(fixture.data),
	} as Parameters<typeof writeIndexWithinRoot>[0];
	const target = join(fixture.data, "results/index.json");
	let signalReadStarted: () => void = () => undefined;
	const readStarted = new Promise<void>((resolve) => {
		signalReadStarted = resolve;
	});
	let releaseRead: () => void = () => undefined;
	const readGate = new Promise<void>((resolve) => {
		releaseRead = resolve;
	});
	let held = false;
	const readCurrent = async () => {
		if (!held) {
			held = true;
			signalReadStarted();
			await readGate;
		}
		try {
			return { sha256: digest(await fs.readFile(target, "utf8")) };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
	};
	const input = { root: "data", entries: [entry("active")], expectedHash: null };
	const active = writeIndexWithinRoot(root, input, fixture.call(), readCurrent, () => undefined);
	await readStarted;
	const queue = (signal: AbortSignal) =>
		writeIndexWithinRoot(
			root,
			{ ...input, entries: [entry("cancelled")] },
			fixture.call(signal),
			async () => null,
			() => undefined,
		);
	return { active, queue, target, releaseRead, root, readCurrent, call: fixture.call };
}

test("an aborted queued activation rejects while the active write is held", async ({ fixture }) => {
	const held = await holdActiveWrite(fixture);
	try {
		const controller = new AbortController();
		const queuedTurn = abortListenerAdded(controller.signal);
		const queued = held.queue(controller.signal);
		await queuedTurn;
		controller.abort(new Error("cancelled while queued"));
		// Abort -> listener -> race rejection -> caller is a pure microtask chain; no IO or lock release is involved.
		expect(await outcomeBeforeNextMacrotask(queued)).toMatchObject({ message: "cancelled while queued" });
	} finally {
		held.releaseRead();
		await Promise.allSettled([held.active]);
	}
	await expect(held.active).resolves.toMatchObject({ written: true, entries: 1 });
	expect(JSON.parse(await fs.readFile(held.target, "utf8"))).toEqual([entry("active")]);
	expect(indexWriterCount()).toBe(0);
});

test("an activation aborted before it reaches the queue never takes the write turn", async ({ fixture }) => {
	const held = await holdActiveWrite(fixture);
	try {
		const controller = new AbortController();
		const queued = held.queue(controller.signal);
		// Still resolving the index directory: the abort lands before any queue listener exists.
		controller.abort(new Error("cancelled before queueing"));
		await expect(queued).rejects.toThrow("cancelled before queueing");
	} finally {
		held.releaseRead();
		await Promise.allSettled([held.active]);
	}
	await expect(held.active).resolves.toMatchObject({ written: true, entries: 1 });
	expect(JSON.parse(await fs.readFile(held.target, "utf8"))).toEqual([entry("active")]);
	expect(indexWriterCount()).toBe(0);
});

test("writers queued behind an active write run in arrival order", async ({ fixture }) => {
	const held = await holdActiveWrite(fixture);
	// Starts a writer and resolves once it waits in the queue; enqueueing follows index-directory IO, not call order.
	const enqueue = async (id: string, after: string) => {
		const signal = new AbortController().signal;
		const waiting = abortListenerAdded(signal);
		const { root, call, readCurrent } = held;
		const input = { root: "data", entries: [entry(id)], expectedHash: digest(after) };
		const result = writeIndexWithinRoot(root, input, call(signal), readCurrent, () => undefined);
		await waiting;
		return { result };
	};
	const serialized = (id: string) => `${JSON.stringify([entry(id)], null, 2)}\n`;
	// Each writer expects the previous one's content, so only first-in-first-out order lets every write succeed.
	const queued: Promise<unknown>[] = [];
	try {
		queued.push((await enqueue("second", serialized("active"))).result);
		queued.push((await enqueue("third", serialized("second"))).result);
	} finally {
		held.releaseRead();
	}
	const settled = await Promise.allSettled([held.active, ...queued]);
	expect(settled.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
	expect(JSON.parse(await fs.readFile(held.target, "utf8"))).toEqual([entry("third")]);
	expect(indexWriterCount()).toBe(0);
});
