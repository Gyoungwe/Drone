import { mkdtemp, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { SessionEvent } from "@drone/shared";
import { afterEach, expect, it, vi } from "vitest";
import {
	PersistedSessionMessagesCache,
	readPersistedSessionMessagesTail,
} from "../services/session-messages-cache";
import { startNshHostDaemon } from "./daemon";
import { SessionHeartbeatTracker, sanitizeHeartbeatText } from "./events-bridge-heartbeat";
import { encodeFrame } from "./protocol";
import { StreamDeltaCoalescer } from "./stream-coalescer";
import { createThinkingTraceState, updateThinkingStep } from "./trace-detail";
import { NshPipeServer } from "./transport";
import type { DroneEvent } from "./types";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const fn of cleanups.splice(0)) await fn();
});

function buildSingleMessageJsonl(dir: string, text: string): string {
	return [
		JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-12-23T00:00:00Z", cwd: dir }),
		JSON.stringify({
			type: "message",
			id: "e-1",
			parentId: null,
			timestamp: "2026-12-23T00:00:01Z",
			message: { role: "user", content: [{ type: "text", text }], timestamp: 1000 },
		}),
	].join("\n");
}

function buildBranchedLargeJsonl(dir: string): string {
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: "b", timestamp: "2026-12-23T00:00:00Z", cwd: dir }),
	];
	let prev: string | null = null;
	for (let i = 0; i < 40; i += 1) {
		lines.push(
			JSON.stringify({
				type: "message",
				id: `old-${i}`,
				parentId: prev,
				timestamp: "2026-12-23T00:00:01Z",
				message: { role: "user", content: [{ type: "text", text: "x".repeat(4000) }], timestamp: 1000 + i },
			}),
		);
		prev = `old-${i}`;
	}
	lines.push(
		JSON.stringify({
			type: "message",
			id: "new-0",
			parentId: null,
			timestamp: "2026-12-23T00:05:00Z",
			message: { role: "user", content: [{ type: "text", text: "branch-b-0" }], timestamp: 5000 },
		}),
		JSON.stringify({
			type: "message",
			id: "new-1",
			parentId: "new-0",
			timestamp: "2026-12-23T00:05:01Z",
			message: { role: "assistant", content: [{ type: "text", text: "branch-b-1" }], timestamp: 5001 },
		}),
	);
	return `${lines.join("\n")}\n`;
}

it("preserves activeRunId and runStartedAt across StreamDeltaCoalescer batches and bounds JSON escape growth", async () => {
	const emitted: DroneEvent[] = [];
	const coalescer = new StreamDeltaCoalescer({
		windowMs: 50,
		maxBatchBytes: 4096,
		now: () => 1000,
		onEmit: (ev) => emitted.push(ev),
	});
	const r1 = { activeRunId: "run-1", runStartedAt: 1000 };
	const r2 = { activeRunId: "run-2", runStartedAt: 2000 };
	coalescer.push({ type: "stream_delta", sessionId: "s1", messageId: "m1", delta: "A", ...r1 });
	coalescer.push({ type: "stream_delta", sessionId: "s1", messageId: "m1", delta: "B", ...r1 });
	coalescer.push({ type: "stream_delta", sessionId: "s1", messageId: "m1", delta: "C", ...r1 });
	coalescer.push({ type: "stream_delta", sessionId: "s1", messageId: "m1", delta: "D", ...r2 });
	coalescer.flush();
	coalescer.dispose();
	expect(emitted).toEqual([
		{ type: "stream_delta", sessionId: "s1", messageId: "m1", delta: "A", ...r1 },
		{ type: "stream_delta", sessionId: "s1", messageId: "m1", delta: "BC", ...r1 },
		{ type: "stream_delta", sessionId: "s1", messageId: "m1", delta: "D", ...r2 },
	]);

	const server = new NshPipeServer({
		onInvoke: async () => null,
		maxFrameBytes: 512,
		streamCoalesceWindowMs: 50,
	});
	cleanups.push(() => server.close());
	for (let i = 0; i < 12; i += 1) {
		server.emitEvent({ type: "stream_delta", sessionId: "s1", messageId: "m1", delta: "\u0000".repeat(8) });
	}
	expect(() => server.flushEvents()).not.toThrow();
});

it("invalidates session cache on atomic rename with identical size+mtime and reports accurate fast-tail hasMore", async () => {
	const dir = await mkdtemp(join(tmpdir(), "drone-rev-cache-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	const target = join(dir, "s.jsonl");
	await writeFile(target, buildSingleMessageJsonl(dir, "alpha"), "utf8");
	const original = await stat(target);
	const cache = new PersistedSessionMessagesCache();
	expect((await cache.readAll(target, dir))[0]).toMatchObject({ role: "user", text: "alpha" });

	const replacement = join(dir, "s.tmp");
	await writeFile(replacement, buildSingleMessageJsonl(dir, "omega"), "utf8");
	await utimes(replacement, original.atime, original.mtime);
	await rename(replacement, target);
	expect((await cache.readAll(target, dir))[0]).toMatchObject({ role: "user", text: "omega" });

	const branched = join(dir, "branched.jsonl");
	await writeFile(branched, buildBranchedLargeJsonl(dir), "utf8");
	const page = await readPersistedSessionMessagesTail(branched, { limit: 2, mediaAgentDir: dir });
	expect(page.fromTailFastPath).toBe(true);
	expect(page.messages).toHaveLength(2);
	expect(page.hasMore).toBe(false);
	expect(page.totalCount).toBe(2);
});

it("does not dedup a post-mutation sessions.list into a pre-mutation in-flight read", async () => {
	const root = await mkdtemp(join(tmpdir(), "drone-rev-daemon-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((r) => {
		releaseFirst = r;
	});
	let calls = 0;
	const listAllSessions = vi.fn(async () => {
		calls += 1;
		if (calls === 1) await firstGate;
		return [];
	});
	const stdio = { input: new PassThrough(), output: new PassThrough() };
	const daemon = await startNshHostDaemon({
		agentDir: root,
		defaultCwd: root,
		workspaceRoots: [root],
		stdio,
		watchResearchPlans: false,
		prewarm: false,
		backend: {
			sessions: {
				listAllSessions,
				listActiveSessionRuntime: () => [],
				listArchivedSessionIds: async () => [],
				archiveSession: async () => undefined,
			} as never,
		},
	});
	cleanups.push(() => daemon.shutdown());
	const frames: Array<Record<string, unknown>> = [];
	stdio.output.setEncoding("utf8").on("data", (chunk: string) => {
		for (const line of chunk.split("\n")) {
			if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>);
		}
	});
	stdio.input.write(encodeFrame({ type: "hello", protocolVersion: 1 }));
	await vi.waitFor(() => expect(frames.some((f) => f.type === "welcome")).toBe(true));

	stdio.input.write(encodeFrame({ type: "invoke", id: "l1", method: "sessions.list", args: [] }));
	await vi.waitFor(() => expect(listAllSessions).toHaveBeenCalledTimes(1));
	stdio.input.write(encodeFrame({ type: "invoke", id: "m1", method: "sessions.archive", args: ["s1"] }));
	await vi.waitFor(() => expect(frames.some((f) => f.id === "m1")).toBe(true));
	stdio.input.write(encodeFrame({ type: "invoke", id: "l2", method: "sessions.list", args: [] }));
	await vi.waitFor(() => expect(listAllSessions).toHaveBeenCalledTimes(2));
	releaseFirst();
	await vi.waitFor(() =>
		expect(frames.some((f) => f.id === "l1") && frames.some((f) => f.id === "l2")).toBe(true),
	);
});

it("avoids heartbeat clear() prefix collision, strips BiDi/CR, and keeps thinking_delta without contentIndex attached", () => {
	let now = 1000;
	const tracker = new SessionHeartbeatTracker({ throttleMs: 1500, now: () => now });
	const update = (text: string) =>
		({
			type: "tool_execution_update",
			toolCallId: "t1",
			toolName: "codemode",
			partialResult: { content: [{ type: "text", text }] },
		}) as unknown as SessionEvent;
	expect(tracker.mapEvent("s", "m1", update("step 1"))).not.toBeNull();
	expect(tracker.mapEvent("s:child", "m2", update("child 1"))).not.toBeNull();
	tracker.clear("s");
	now = 1500;
	expect(tracker.mapEvent("s:child", "m2", update("child 2"))).toBeNull();
	expect(sanitizeHeartbeatText("10%\r20%\u202e\u061c")).toBe("10%");

	const thinking = createThinkingTraceState();
	const s1 = updateThinkingStep(
		thinking,
		"sess",
		"think-m-2-1",
		{ type: "thinking_start", contentIndex: 2 },
		10,
	);
	const s2 = updateThinkingStep(
		thinking,
		"sess",
		"think-m-0-1",
		{ type: "thinking_delta", delta: "hello" },
		20,
	);
	const s3 = updateThinkingStep(thinking, "sess", "think-m-0-1", { type: "thinking_end" }, 30);
	expect([s1.id, s2.id, s3.id]).toEqual(["think-m-2-1", "think-m-2-1", "think-m-2-1"]);
	expect(s3).toMatchObject({ status: "done", durationMs: 20, detail: "hello" });
});

function createGate() {
	let open!: () => void;
	const wait = new Promise<void>((r) => {
		open = r;
	});
	return { wait, open };
}

async function setupRaceDaemon(root: string) {
	let mutated = false;
	const mutationGate = createGate();
	const staleReadGate = createGate();
	const p3Gate = createGate();
	let listCalls = 0;
	let providerCalls = 0;
	const listAllSessions = vi.fn(async () => {
		if (++listCalls === 1) {
			await staleReadGate.wait;
			return [];
		}
		return mutated ? [{ sessionId: "s-after", name: "after", cwd: root, messageCount: 1, updatedAt: 1 }] : [];
	});
	const listProviders = vi.fn(async () => {
		const call = ++providerCalls;
		if (call === 1) await staleReadGate.wait;
		if (call === 2) await p3Gate.wait;
		return [{ id: `call-${call}` }];
	});
	const archiveSession = vi.fn(async () => {
		await mutationGate.wait;
		mutated = true;
	});
	const stdio = { input: new PassThrough(), output: new PassThrough() };
	const daemon = await startNshHostDaemon({
		agentDir: root,
		defaultCwd: root,
		workspaceRoots: [root],
		stdio,
		watchResearchPlans: false,
		prewarm: false,
		backend: {
			sessions: {
				listAllSessions,
				listActiveSessionRuntime: () => [],
				listArchivedSessionIds: async () => [],
				archiveSession,
			} as never,
			settings: { listProviders } as never,
		},
	});
	cleanups.push(() => daemon.shutdown());
	const frames: Array<Record<string, unknown>> = [];
	stdio.output.setEncoding("utf8").on("data", (chunk: string) => {
		for (const line of chunk.split("\n"))
			if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>);
	});
	stdio.input.write(encodeFrame({ type: "hello", protocolVersion: 1 }));
	await vi.waitFor(() => expect(frames.some((f) => f.type === "welcome")).toBe(true));
	const send = (id: string, method: string, args: unknown[]) =>
		stdio.input.write(encodeFrame({ type: "invoke", id, method, args }));
	return {
		frames,
		send,
		listAllSessions,
		listProviders,
		archiveSession,
		getProviderCalls: () => providerCalls,
		releaseMutation: mutationGate.open,
		releaseStaleRead: staleReadGate.open,
		releaseP3: p3Gate.open,
	};
}

it("prevents reads started during a slow mutation from polluting post-mutation reads and invalidates on refresh", async () => {
	const root = await mkdtemp(join(tmpdir(), "drone-rev-daemon-race-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const h = await setupRaceDaemon(root);

	h.send("m1", "sessions.archive", ["s-after"]);
	await vi.waitFor(() => expect(h.archiveSession).toHaveBeenCalledTimes(1));
	h.send("l1", "sessions.list", []);
	await vi.waitFor(() => expect(h.listAllSessions).toHaveBeenCalledTimes(1));
	h.send("p1", "settings.listProviders", [{ forceNetwork: false }]);
	await vi.waitFor(() => expect(h.listProviders).toHaveBeenCalledTimes(1));
	h.releaseMutation();
	await vi.waitFor(() => expect(h.frames.some((f) => f.id === "m1")).toBe(true));

	h.send("l2", "sessions.list", []);
	await vi.waitFor(() => expect(h.frames.some((f) => f.id === "l2")).toBe(true));
	expect(h.listAllSessions).toHaveBeenCalledTimes(2);
	expect(JSON.stringify(h.frames.find((f) => f.id === "l2"))).toContain("s-after");

	h.send("p3", "settings.listProviders", [{ forceNetwork: false }]);
	await vi.waitFor(() => expect(h.getProviderCalls()).toBe(2));
	h.send("p2", "settings.listProviders", [{ forceNetwork: true }]);
	await vi.waitFor(() => expect(h.frames.some((f) => f.id === "p2")).toBe(true));
	expect(h.getProviderCalls()).toBe(3);
	expect(JSON.stringify(h.frames.find((f) => f.id === "p2"))).toContain("call-3");

	h.send("p4", "settings.listProviders", [{ forceNetwork: false }]);
	await vi.waitFor(() => expect(h.frames.some((f) => f.id === "p4")).toBe(true));
	expect(h.getProviderCalls()).toBe(4);
	expect(JSON.stringify(h.frames.find((f) => f.id === "p4"))).toContain("call-4");

	h.releaseP3();
	h.releaseStaleRead();
	await vi.waitFor(() =>
		expect(["l1", "p1", "p3"].every((id) => h.frames.some((f) => f.id === id))).toBe(true),
	);
});
