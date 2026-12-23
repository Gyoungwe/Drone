#!/usr/bin/env node
/**
 * Item #572-P2 independent Node benchmark:
 * 1. NDJSON zero-reencode + stream_delta coalescing (10/100 chunks, 1 peer & 3 peers)
 * 2. 1000-line persisted session repeated read (cold vs warm mtime+size LRU cache vs fast tail-40)
 * 3. Cold-start concurrent first-screen dedup & prewarm deferral
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { PassThrough, Writable } from "node:stream";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { encodeFrame } = await jiti.import("../packages/backend/src/nsh-host/protocol.ts");
const { NshPipeServer } = await jiti.import("../packages/backend/src/nsh-host/transport.ts");
const { startNshHostDaemon } = await jiti.import("../packages/backend/src/nsh-host/daemon.ts");
const { readSessionMessagesFromContent } = await jiti.import("../packages/backend/src/session/messages.ts");
const { PersistedSessionMessagesCache, readPersistedSessionMessagesTail } = await jiti.import(
	"../packages/backend/src/services/session-messages-cache.ts",
);

function median(samples) {
	const sorted = [...samples].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

async function measureMedian(runs, warmup, fn) {
	const samples = [];
	for (let i = 0; i < warmup + runs; i += 1) {
		const t0 = performance.now();
		await fn();
		const dt = performance.now() - t0;
		if (i >= warmup) samples.push(dt);
	}
	return median(samples);
}

function makeSinkStream() {
	let bytes = 0;
	let writes = 0;
	const stream = new Writable({
		write(chunk, _enc, cb) {
			bytes += Buffer.byteLength(chunk);
			writes += 1;
			cb();
		},
	});
	return {
		stream,
		reset() {
			bytes = 0;
			writes = 0;
		},
		stats: () => ({ bytes, writes }),
	};
}

async function benchBaselineWire(chunksPerBurst, bursts, peerCount) {
	const sinks = Array.from({ length: peerCount }, () => makeSinkStream());
	let seq = 0;
	let lastStats = { totalBytes: 0, totalFrames: 0 };
	const ms = await measureMedian(11, 4, () => {
		for (const s of sinks) s.reset();
		for (let b = 0; b < bursts; b += 1) {
			const messageId = `m-${b}`;
			for (let i = 0; i < chunksPerBurst; i += 1) {
				seq += 1;
				const frame = {
					type: "event",
					seq,
					event: { type: "stream_delta", sessionId: "s1", messageId, delta: "科研分析片段" },
				};
				// Legacy behavior: encode once inside EventRingBuffer.push, then re-encode per peer in transport.
				encodeFrame(frame);
				for (const sink of sinks) sink.stream.write(encodeFrame(frame));
			}
			seq += 1;
			const doneFrame = {
				type: "event",
				seq,
				event: { type: "stream_delta", sessionId: "s1", messageId, delta: "", done: true },
			};
			encodeFrame(doneFrame);
			for (const sink of sinks) sink.stream.write(encodeFrame(doneFrame));
		}
		lastStats = sinks.reduce(
			(acc, s) => {
				const st = s.stats();
				return { totalBytes: acc.totalBytes + st.bytes, totalFrames: acc.totalFrames + st.writes };
			},
			{ totalBytes: 0, totalFrames: 0 },
		);
	});
	return { ms, stats: lastStats };
}

async function benchOptimizedWire(chunksPerBurst, bursts, peerCount) {
	const server = new NshPipeServer({
		onInvoke: async () => null,
		streamCoalesceWindowMs: 16,
		streamCoalesceMaxBytes: 4096,
	});
	const sinks = Array.from({ length: peerCount }, () => makeSinkStream());
	for (const sink of sinks) {
		const input = new PassThrough();
		server.attachStdio(input, sink.stream);
		input.write(encodeFrame({ type: "hello", protocolVersion: 1 }));
	}
	try {
		let lastStats = { totalBytes: 0, totalFrames: 0 };
		const ms = await measureMedian(11, 4, () => {
			for (const s of sinks) s.reset();
			for (let b = 0; b < bursts; b += 1) {
				const messageId = `m-${b}`;
				for (let i = 0; i < chunksPerBurst; i += 1) {
					server.emitEvent({ type: "stream_delta", sessionId: "s1", messageId, delta: "科研分析片段" });
				}
				server.emitEvent({ type: "stream_delta", sessionId: "s1", messageId, delta: "", done: true });
			}
			lastStats = sinks.reduce(
				(acc, s) => {
					const st = s.stats();
					return { totalBytes: acc.totalBytes + st.bytes, totalFrames: acc.totalFrames + st.writes };
				},
				{ totalBytes: 0, totalFrames: 0 },
			);
		});
		return { ms, stats: lastStats };
	} finally {
		await server.close();
	}
}

function build1000LineSession(cwd) {
	const lines = [
		JSON.stringify({
			type: "session",
			version: 3,
			id: "bench-1000",
			timestamp: "2026-12-23T00:00:00.000Z",
			cwd,
		}),
	];
	let parentId = null;
	for (let i = 0; i < 1000; i += 1) {
		const id = `msg-${i}`;
		const role = i % 2 === 0 ? "user" : "assistant";
		lines.push(
			JSON.stringify({
				type: "message",
				id,
				parentId,
				timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
				message: {
					role,
					content: [{ type: "text", text: `第${i}轮：${"基因调控网络与科研报告摘要。".repeat(12)}` }],
					timestamp: 1_700_000_000_000 + i * 1000,
				},
			}),
		);
		parentId = id;
	}
	return `${lines.join("\n")}\n`;
}

async function benchColdStartCoordination(tempDir) {
	const agentDir = join(tempDir, "agent");
	const cwd = join(tempDir, "proj");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	let sessionCalls = 0;
	let providerCalls = 0;
	let slashCalls = 0;
	const stdio = { input: new PassThrough(), output: new PassThrough() };
	const daemon = await startNshHostDaemon({
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: [cwd],
		stdio,
		watchResearchPlans: false,
		prewarm: true,
		prewarmDelayMs: 10,
		backend: {
			sessions: {
				listAllSessions: async () => {
					sessionCalls += 1;
					await new Promise((r) => setTimeout(r, 25));
					return [];
				},
				listActiveSessionRuntime: () => [],
				listArchivedSessionIds: async () => [],
				listSlashCommandsForCwd: async () => {
					slashCalls += 1;
					return [];
				},
			},
			settings: {
				listProviders: async () => {
					providerCalls += 1;
					return [];
				},
				getSettings: () => ({
					language: "zh",
					defaultModel: "",
					autoCompact: true,
					permissionMode: "default",
				}),
			},
		},
	});
	try {
		let results = 0;
		const done = new Promise((resolve) => {
			stdio.output.setEncoding("utf8").on("data", (chunk) => {
				for (const line of chunk.split("\n")) {
					if (!line.trim()) continue;
					const frame = JSON.parse(line);
					if (frame.type === "result") {
						results += 1;
						if (results === 4) resolve();
					}
				}
			});
		});
		const t0 = performance.now();
		stdio.input.write(encodeFrame({ type: "hello", protocolVersion: 1 }));
		for (const id of ["c1", "c2", "c3", "c4"]) {
			stdio.input.write(encodeFrame({ type: "invoke", id, method: "sessions.list", args: [] }));
		}
		await done;
		const firstScreenMs = performance.now() - t0;
		const prewarmDuringFirstScreen = providerCalls + slashCalls;
		await new Promise((r) => setTimeout(r, 60));
		return { firstScreenMs, sessionCalls, prewarmDuringFirstScreen, providerCalls, slashCalls };
	} finally {
		await daemon.shutdown();
	}
}

async function main() {
	console.log("=== Item #572-P2 Host Performance Benchmark ===");
	console.log(`Node ${process.version} | ${process.platform}/${process.arch}\n`);

	const wireCases = [
		{ label: "10-chunk batch × 200 bursts (1 peer)", chunks: 10, bursts: 200, peers: 1 },
		{ label: "100-chunk batch × 50 bursts (1 peer)", chunks: 100, bursts: 50, peers: 1 },
		{ label: "100-chunk batch × 50 bursts (3 peers)", chunks: 100, bursts: 50, peers: 3 },
	];

	console.log("[1] NDJSON Zero-Reencode + Stream Delta Coalescing");
	for (const c of wireCases) {
		const base = await benchBaselineWire(c.chunks, c.bursts, c.peers);
		const opt = await benchOptimizedWire(c.chunks, c.bursts, c.peers);
		const speedup = base.ms / Math.max(opt.ms, 0.001);
		console.log(
			`  - ${c.label}: before=${base.ms.toFixed(3)}ms (${base.stats.totalFrames} writes, ${base.stats.totalBytes}B) -> after=${opt.ms.toFixed(3)}ms (${opt.stats.totalFrames} writes, ${opt.stats.totalBytes}B) | speedup=${speedup.toFixed(2)}x`,
		);
	}

	console.log("\n[2] 1000-Line Persisted Session Read (Warm mtime+size LRU & Cold Fast Tail-40)");
	const tempDir = await mkdtemp(join(tmpdir(), "drone-572-bench-"));
	try {
		const sessionFile = join(tempDir, "session-1000.jsonl");
		await writeFile(sessionFile, build1000LineSession(tempDir), "utf8");
		const reads = 25;

		const baseWarmMs = await measureMedian(7, 2, async () => {
			for (let i = 0; i < reads; i += 1) {
				const raw = await readFile(sessionFile, "utf8");
				const parsed = readSessionMessagesFromContent(raw, undefined, { mediaAgentDir: tempDir });
				if (parsed.length !== 1000) throw new Error("unexpected length");
			}
		});

		const cache = new PersistedSessionMessagesCache();
		await cache.readAll(sessionFile, tempDir);
		const optWarmMs = await measureMedian(7, 2, async () => {
			for (let i = 0; i < reads; i += 1) {
				const parsed = await cache.readAll(sessionFile, tempDir);
				if (parsed.length !== 1000) throw new Error("unexpected length");
			}
		});

		const coldFullMs = await measureMedian(9, 2, async () => {
			const raw = await readFile(sessionFile, "utf8");
			const parsed = readSessionMessagesFromContent(raw, undefined, { mediaAgentDir: tempDir });
			if (parsed.length !== 1000) throw new Error("unexpected length");
		});
		const coldTailMs = await measureMedian(9, 2, async () => {
			const page = await readPersistedSessionMessagesTail(sessionFile, { limit: 40, mediaAgentDir: tempDir });
			if (page.messages.length !== 40 || !page.fromTailFastPath) throw new Error("tail fast path missed");
		});

		console.log(
			`  - 1000-line repeated read × ${reads} switches: before=${baseWarmMs.toFixed(3)}ms -> warm-cache=${optWarmMs.toFixed(3)}ms | speedup=${(baseWarmMs / Math.max(optWarmMs, 0.001)).toFixed(2)}x`,
		);
		console.log(
			`  - 1000-line cold tail-40 read: before(full)=${coldFullMs.toFixed(3)}ms -> after(fast-tail)=${coldTailMs.toFixed(3)}ms | speedup=${(coldFullMs / Math.max(coldTailMs, 0.001)).toFixed(2)}x`,
		);

		console.log("\n[3] Cold-Start Concurrent Dedup & Prewarm Deferral");
		const cold = await benchColdStartCoordination(tempDir);
		console.log(
			`  - 4 concurrent sessions.list -> ${cold.sessionCalls} backend call (4->1), prewarm collisions during first screen=${cold.prewarmDuringFirstScreen}, deferred prewarm after idle: providers=${cold.providerCalls}, slash=${cold.slashCalls}, firstScreen=${cold.firstScreenMs.toFixed(2)}ms`,
		);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

await main();
