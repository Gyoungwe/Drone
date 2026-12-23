import { appendFile, mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { SessionMeta } from "@drone/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionMessageService } from "../services/session-messages";
import {
	PersistedSessionMessagesCache,
	readPersistedSessionMessagesTail,
} from "../services/session-messages-cache";
import { startNshHostDaemon } from "./daemon";
import { EventRingBuffer, encodeFrame } from "./protocol";
import { StreamDeltaCoalescer } from "./stream-coalescer";
import { NshPipeServer } from "./transport";
import type { DroneEvent } from "./types";

const cleanups: Array<() => Promise<void>> = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(async () => {
	vi.restoreAllMocks();
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	for (const fn of cleanups.splice(0)) await fn();
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function attachPeer(server: NshPipeServer, lastSeq?: number, preEncodedHello?: string) {
	const input = new PassThrough();
	const output = new PassThrough();
	const frames: Array<Record<string, unknown>> = [];
	output.setEncoding("utf8").on("data", (chunk: string) => {
		for (const line of chunk.split("\n")) {
			if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>);
		}
	});
	const detach = server.attachStdio(input, output);
	input.write(
		preEncodedHello ??
			encodeFrame({ type: "hello", protocolVersion: 1, ...(lastSeq !== undefined ? { lastSeq } : {}) }),
	);
	return { input, output, frames, detach };
}

function buildJsonlSession(sessionId: string, cwd: string, count: number, padText = "科研分析内容"): string {
	const lines = [
		JSON.stringify({
			type: "session",
			version: 3,
			id: sessionId,
			timestamp: "2026-12-23T00:00:00.000Z",
			cwd,
		}),
	];
	let prevId: string | null = null;
	for (let i = 0; i < count; i += 1) {
		const id = `e-${i}`;
		lines.push(
			JSON.stringify({
				type: "message",
				id,
				parentId: prevId,
				timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
				message: {
					role: i % 2 === 0 ? "user" : "assistant",
					content: [{ type: "text", text: `msg-${i}:${padText}` }],
					timestamp: 1_700_000_000_000 + i * 1000,
				},
			}),
		);
		prevId = id;
	}
	return `${lines.join("\n")}\n`;
}

function makeMessageService(metas: Map<string, SessionMeta>, maxEntries = 2) {
	return new SessionMessageService(
		{
			runtime: {} as never,
			registry: { get: () => undefined },
			sessionEngine: {} as never,
			listAllSessions: async () => [...metas.values()],
			findSessionMeta: async (id) => metas.get(id),
			openSession: vi.fn(),
			requireSession: () => {
				throw new Error("not live");
			},
			log: { info: () => undefined },
		},
		{ maxEntries },
	);
}

it("NDJSON zero-reencode: encodes each event once across ring buffer, multiple peers, and reconnect replay", async () => {
	const server = new NshPipeServer({ onInvoke: async () => null, streamCoalesceWindowMs: 0 });
	cleanups.push(() => server.close());
	const peers = [attachPeer(server), attachPeer(server), attachPeer(server)];
	await vi.waitFor(() => expect(peers.every((p) => p.frames[0]?.type === "welcome")).toBe(true));

	const stringifySpy = vi.spyOn(JSON, "stringify");
	server.emitEvent({ type: "connection_state", state: "connected", detail: "zero-reencode" });
	await vi.waitFor(() => expect(peers.every((p) => p.frames.length === 2)).toBe(true));
	expect(stringifySpy).toHaveBeenCalledTimes(1);

	const helloReplay = encodeFrame({ type: "hello", protocolVersion: 1, lastSeq: 0 });
	stringifySpy.mockClear();
	const reconnected = attachPeer(server, 0, helloReplay);
	await vi.waitFor(() => expect(reconnected.frames.length).toBe(2));
	expect(stringifySpy).toHaveBeenCalledTimes(1);
	expect(reconnected.frames[1]).toEqual(peers[0]?.frames[1]);

	const ring = new EventRingBuffer(4);
	const entry = ring.pushEncoded({ type: "access_mode", mode: "readonly" });
	expect(ring.sinceEncoded(0)).toEqual([entry]);
	expect(ring.since(0)).toEqual([entry.frame]);
});

it("stream coalescing: emits first delta immediately (0ms TTFT), coalesces subsequent deltas, and flushes before non-text events", async () => {
	const server = new NshPipeServer({
		onInvoke: async () => null,
		streamCoalesceWindowMs: 40,
		streamCoalesceMaxBytes: 4096,
	});
	cleanups.push(() => server.close());
	const peer = attachPeer(server);
	await vi.waitFor(() => expect(peer.frames[0]?.type === "welcome").toBe(true));

	server.emitEvent({ type: "stream_delta", sessionId: "s1", messageId: "m1", delta: "首" });
	expect(server.currentSeq()).toBe(1);
	for (let i = 0; i < 19; i += 1) {
		server.emitEvent({ type: "stream_delta", sessionId: "s1", messageId: "m1", delta: `块${i}` });
	}
	expect(server.currentSeq()).toBe(1);

	server.emitEvent({ type: "tool_stage", sessionId: "s1", stage: "read", phase: "running" });
	expect(server.currentSeq()).toBe(3);
	server.emitEvent({ type: "stream_delta", sessionId: "s1", messageId: "m1", delta: "A" });
	server.emitEvent({ type: "stream_delta", sessionId: "s1", messageId: "m1", delta: "B" });
	server.emitEvent({ type: "stream_delta", sessionId: "s2", messageId: "m2", delta: "X" });
	server.emitEvent({
		type: "stream_delta",
		sessionId: "s1",
		messageId: "m1",
		delta: "",
		todos: [{ content: "verify", status: "in_progress" }],
	});
	server.emitEvent({ type: "stream_delta", sessionId: "s1", messageId: "m1", delta: "", done: true });

	await vi.waitFor(() => expect(peer.frames.length).toBe(1 + server.currentSeq()));
	const eventFrames = peer.frames.slice(1);
	expect(eventFrames.map((f) => Number(f.seq))).toEqual(eventFrames.map((_, i) => i + 1));
	const s1Text = eventFrames
		.map((f) => f.event as DroneEvent)
		.filter(
			(e): e is Extract<DroneEvent, { type: "stream_delta" }> =>
				e.type === "stream_delta" && e.sessionId === "s1",
		)
		.map((e) => e.delta)
		.join("");
	expect(s1Text).toBe(`首${Array.from({ length: 19 }, (_, i) => `块${i}`).join("")}AB`);
	expect(eventFrames.map((f) => (f.event as DroneEvent).type).indexOf("tool_stage")).toBe(2);
	const lastEvent = eventFrames.at(-1)?.event as Extract<DroneEvent, { type: "stream_delta" }> | undefined;
	expect(lastEvent?.done).toBe(true);
});

it("flushes on byte threshold and on peer disconnect without dropping text on replay", async () => {
	const emitted: DroneEvent[] = [];
	let now = 1000;
	const coalescer = new StreamDeltaCoalescer({
		windowMs: 50,
		maxBatchBytes: 16,
		now: () => now,
		onEmit: (ev) => emitted.push(ev),
	});
	coalescer.push({ type: "stream_delta", sessionId: "s", messageId: "m", delta: "0" });
	coalescer.push({ type: "stream_delta", sessionId: "s", messageId: "m", delta: "12345678" });
	coalescer.push({ type: "stream_delta", sessionId: "s", messageId: "m", delta: "abcdefgh" });
	expect(emitted).toHaveLength(2);
	expect((emitted[1] as Extract<DroneEvent, { type: "stream_delta" }>).delta).toBe("12345678abcdefgh");
	now += 60;
	coalescer.push({ type: "stream_delta", sessionId: "s", messageId: "m", delta: "Z" });
	expect(emitted).toHaveLength(3);
	coalescer.dispose();

	const server = new NshPipeServer({ onInvoke: async () => null, streamCoalesceWindowMs: 100 });
	cleanups.push(() => server.close());
	const first = attachPeer(server);
	await vi.waitFor(() => expect(first.frames[0]?.type === "welcome").toBe(true));
	server.emitEvent({ type: "stream_delta", sessionId: "s", messageId: "m", delta: "Hello" });
	server.emitEvent({ type: "stream_delta", sessionId: "s", messageId: "m", delta: " World" });
	expect(server.currentSeq()).toBe(1);
	first.detach();
	expect(server.currentSeq()).toBe(2);

	const reconnected = attachPeer(server, 1);
	await vi.waitFor(() => expect(reconnected.frames.length).toBe(2));
	expect(reconnected.frames[1]).toMatchObject({
		type: "event",
		seq: 2,
		event: { type: "stream_delta", sessionId: "s", messageId: "m", delta: " World" },
	});
});

it("session cache: caches by filePath+mtime+size, invalidates on mutation/delete, enforces LRU, and isolates arrays", async () => {
	const root = await makeTempDir("drone-572-cache-");
	process.env.PI_CODING_AGENT_DIR = root;
	const [f1, f2, f3] = [join(root, "s1.jsonl"), join(root, "s2.jsonl"), join(root, "s3.jsonl")];
	await writeFile(f1, buildJsonlSession("s1", root, 10), "utf8");
	await writeFile(f2, buildJsonlSession("s2", root, 4), "utf8");
	await writeFile(f3, buildJsonlSession("s3", root, 6), "utf8");

	const metas = new Map<string, SessionMeta>([
		["s1", { sessionId: "s1", sessionFile: f1, cwd: root, active: false, messageCount: 10, createdAt: 1 }],
		["s2", { sessionId: "s2", sessionFile: f2, cwd: root, active: false, messageCount: 4, createdAt: 1 }],
		["s3", { sessionId: "s3", sessionFile: f3, cwd: root, active: false, messageCount: 6, createdAt: 1 }],
	]);
	const service = makeMessageService(metas, 2);

	const first = await service.peekSessionMessages("s1");
	expect(first).toHaveLength(10);
	first?.pop();
	expect(await service.peekSessionMessages("s1")).toHaveLength(10);

	const extra = JSON.stringify({
		type: "message",
		id: "e-10",
		parentId: "e-9",
		timestamp: "2026-12-23T01:00:00.000Z",
		message: {
			role: "user",
			content: [{ type: "text", text: "fresh-append" }],
			timestamp: 1_700_001_000_000,
		},
	});
	await appendFile(f1, `${extra}\n`, "utf8");
	const updated = await service.peekSessionMessages("s1");
	expect(updated).toHaveLength(11);
	expect(updated?.at(-1)).toMatchObject({ role: "user", text: "fresh-append" });

	const cache = new PersistedSessionMessagesCache({ maxEntries: 2 });
	await cache.readAll(f1, root);
	await cache.readAll(f2, root);
	await cache.readAll(f1, root);
	await cache.readAll(f3, root);
	expect(cache.size()).toBe(2);

	await unlink(f2);
	expect(await service.peekSessionMessages("s2")).toBeNull();
});

it("uses fast tail-window reader on large cold files and matches full parse", async () => {
	const root = await makeTempDir("drone-572-tail-");
	process.env.PI_CODING_AGENT_DIR = root;
	const bigFile = join(root, "big-1000.jsonl");
	await writeFile(bigFile, buildJsonlSession("big", root, 1000, "基因组分析".repeat(40)), "utf8");

	const tailPage = await readPersistedSessionMessagesTail(bigFile, { limit: 40, mediaAgentDir: root });
	expect(tailPage.fromTailFastPath).toBe(true);
	expect(tailPage.hasMore).toBe(true);
	expect(tailPage.messages).toHaveLength(40);

	const cache = new PersistedSessionMessagesCache();
	const full = await cache.readAll(bigFile, root);
	expect(full).toHaveLength(1000);
	const stripCycleId = (rows: typeof full) =>
		rows.map((m) => (m.role === "assistant" ? { ...m, cycleId: "" } : m));
	expect(stripCycleId(tailPage.messages)).toEqual(stripCycleId(full.slice(-40)));

	const prevPage = await cache.readTail(bigFile, { limit: 40, before: 960, mediaAgentDir: root });
	expect(prevPage.fromTailFastPath).toBe(false);
	expect(prevPage.totalCount).toBe(1000);
	expect(prevPage.nextCursor).toBe(920);
	expect(prevPage.messages).toEqual(full.slice(920, 960));
});

async function setupColdStartFixture() {
	const root = await makeTempDir("drone-572-daemon-");
	const agentDir = join(root, "agent");
	const cwd = join(root, "proj");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	let releaseSessions!: () => void;
	const sessionsGate = new Promise<void>((r) => {
		releaseSessions = r;
	});
	const events: string[] = [];
	const listAllSessions = vi.fn(async () => {
		events.push("sessions:start");
		await sessionsGate;
		events.push("sessions:end");
		return [];
	});
	const listProviders = vi.fn(async () => {
		events.push("providers:start");
		await new Promise((r) => setTimeout(r, 10));
		return [];
	});
	const listSlashCommandsForCwd = vi.fn(async () => {
		events.push("slash:start");
		return [];
	});
	const stdio = { input: new PassThrough(), output: new PassThrough() };
	const daemon = await startNshHostDaemon({
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: [cwd],
		stdio,
		watchResearchPlans: false,
		prewarm: true,
		prewarmDelayMs: 20,
		backend: {
			sessions: {
				listAllSessions,
				listActiveSessionRuntime: () => [],
				listArchivedSessionIds: async () => [],
				listSlashCommandsForCwd,
			} as never,
			settings: {
				listProviders,
				getSettings: () => ({
					language: "zh",
					defaultModel: "",
					autoCompact: true,
					permissionMode: "default",
				}),
			} as never,
		},
	});
	cleanups.push(() => daemon.shutdown());
	return { stdio, events, releaseSessions, listAllSessions, listProviders, listSlashCommandsForCwd };
}

describe("Item #572-P2: Cold-start prewarm deferral & in-flight dedup", () => {
	it("defers background prewarm until first-screen invokes finish, skips warmed keys, and dedups concurrent reads", async () => {
		const { stdio, events, releaseSessions, listAllSessions, listProviders, listSlashCommandsForCwd } =
			await setupColdStartFixture();
		const outFrames: Array<Record<string, unknown>> = [];
		stdio.output.setEncoding("utf8").on("data", (chunk: string) => {
			for (const line of chunk.split("\n")) {
				if (line.trim()) outFrames.push(JSON.parse(line) as Record<string, unknown>);
			}
		});
		stdio.input.write(encodeFrame({ type: "hello", protocolVersion: 1 }));
		await vi.waitFor(() => expect(outFrames.some((f) => f.type === "welcome")).toBe(true));

		for (const id of ["r1", "r2", "r3"]) {
			stdio.input.write(encodeFrame({ type: "invoke", id, method: "sessions.list", args: [] }));
		}
		await vi.waitFor(() => expect(listAllSessions).toHaveBeenCalledTimes(1));

		await new Promise((r) => setTimeout(r, 45));
		expect(listProviders).toHaveBeenCalledTimes(0);
		expect(listSlashCommandsForCwd).toHaveBeenCalledTimes(0);

		releaseSessions();
		await vi.waitFor(() => expect(outFrames.filter((f) => f.type === "result").length).toBe(3));
		await vi.waitFor(() => expect(listSlashCommandsForCwd).toHaveBeenCalledTimes(1));

		expect(listAllSessions).toHaveBeenCalledTimes(1);
		expect(listProviders).toHaveBeenCalledTimes(1);
		expect(events.indexOf("sessions:end")).toBeLessThan(events.indexOf("providers:start"));
		expect(events.indexOf("providers:start")).toBeLessThan(events.indexOf("slash:start"));
	});
});
