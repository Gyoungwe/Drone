import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { listMemoryConflicts } from "../services/memory-conflicts-store";
import { MEMORY_LEDGER_CHANGED_TOPIC, MemorySyncBus } from "../services/memory-sync-bus";
import { buildMemoryVectorKey, MemoryVectorCache } from "../services/memory-vector-cache";
import { ASK_USER_ANSWERED_TOPIC, markAskUserAnsweredEvent } from "./ask-user-memory-proposal";
import { makeHarnessExtension } from "./harness";
import { HarnessHost } from "./harness-host";
import { MEMORY_CONFLICT_CHANNEL, MEMORY_VECTOR_LOOKUP_CHANNEL } from "./memory-host-bridges";

const dirs: string[] = [];
const tempDir = (prefix: string) => {
	const d = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(d);
	return d;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function createFakePi() {
	const hooks = new Map<string, Array<(...args: unknown[]) => void>>();
	const events = new Map<string, Set<(payload: unknown) => void>>();
	const appended: Array<{ type: string; data: unknown }> = [];
	const pi = {
		on(name: string, fn: (...args: unknown[]) => void) {
			const list = hooks.get(name) ?? [];
			list.push(fn);
			hooks.set(name, list);
		},
		registerTool: vi.fn(),
		appendEntry(type: string, data: unknown) {
			appended.push({ type, data });
		},
		events: {
			on(topic: string, fn: (payload: unknown) => void) {
				const set = events.get(topic) ?? new Set();
				set.add(fn);
				events.set(topic, set);
				return () => set.delete(fn);
			},
			emit(topic: string, payload: unknown) {
				for (const fn of [...(events.get(topic) ?? [])]) fn(payload);
			},
		},
	};
	const emitHook = (name: string, event: unknown, ctx: unknown) => {
		for (const fn of hooks.get(name) ?? []) fn(event, ctx);
	};
	return { pi, appended, emitHook };
}

function fakeCtx(sessionId: string, cwd: string, trusted: boolean) {
	return {
		cwd,
		hasUI: false,
		isProjectTrusted: () => trusted,
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => [],
		},
	};
}

it("injects shared memorySyncBus via deps(), isolates /proj vs /proj-secret & untrusted sessions, and unsubscribes on shutdown", () => {
	const root = tempDir("harness-sync-");
	const [agentDir, proj, projSecret] = [join(root, "agent"), join(root, "proj"), join(root, "proj-secret")];
	for (const d of [agentDir, proj, projSecret]) mkdirSync(d, { recursive: true });
	const syncBus = new MemorySyncBus();
	const host = new HarnessHost({
		roots: () => [],
		agentDir: () => agentDir,
		keyProtector: () => undefined,
	});
	host.setMemorySyncBus(syncBus);
	const deps = host.deps();
	expect(deps.memorySyncBus).toBe(syncBus);
	const mount = (sid: string, cwd: string, trusted: boolean) => {
		const fake = createFakePi();
		const received: unknown[] = [];
		fake.pi.events.on(MEMORY_LEDGER_CHANGED_TOPIC, (p) => received.push(p));
		(makeHarnessExtension(deps, "main") as { factory: (api: never) => void }).factory(fake.pi as never);
		fake.emitHook("session_start", {}, fakeCtx(sid, cwd, trusted));
		return { fake, received };
	};
	const a = mount("sess-a", proj, true);
	const secret = mount("sess-secret", projSecret, true);
	const untrusted = mount("sess-untrusted", proj, false);

	syncBus.publishChange({ scope: "project", projectCwd: proj, kind: "add", deltaSummary: "Use GRCh38" });
	expect([a.received.length, secret.received.length, untrusted.received.length]).toEqual([1, 0, 0]);

	syncBus.publishChange({ scope: "global", kind: "update", deltaSummary: "Prefer concise replies" });
	expect([a.received.length, secret.received.length, untrusted.received.length]).toEqual([2, 1, 1]);

	a.fake.emitHook("session_shutdown", {}, fakeCtx("sess-a", proj, true));
	syncBus.publishChange({ scope: "global", kind: "update", deltaSummary: "After shutdown" });
	expect([a.received.length, secret.received.length]).toEqual([2, 2]);
});

it("wires askUserMemory through HarnessHost.deps() to auto-apply confirmed ask_user answers and broadcast sync", async () => {
	const root = tempDir("harness-ask-");
	const agentDir = join(root, "agent");
	const proj = join(root, "proj");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(proj, { recursive: true });

	const syncBus = new MemorySyncBus();
	const applyEntry = vi.fn(async () => ({ file: "feedback_style.md", revisionId: 7 }));
	const host = new HarnessHost({
		roots: () => [],
		agentDir: () => agentDir,
		keyProtector: () => undefined,
	});
	host.setMemorySyncBus(syncBus);
	host.setAskUserMemory({ agentDir, syncBus, applyEntry });

	const fake = createFakePi();
	const synced: unknown[] = [];
	fake.pi.events.on(MEMORY_LEDGER_CHANGED_TOPIC, (p) => synced.push(p));

	(makeHarnessExtension(host.deps(), "main") as { factory: (api: never) => void }).factory(fake.pi as never);
	fake.emitHook("session_start", {}, fakeCtx("sess-ask", proj, true));

	const evt = markAskUserAnsweredEvent({
		v: 1,
		sessionId: "sess-ask",
		request: {
			toolCallId: "tc-1",
			title: "Citation Style",
			questions: [
				{
					id: "q1",
					label: "Citation preference",
					prompt: "Which citation style do you prefer for all projects?",
					type: "single",
					required: true,
					options: [
						{ value: "nature", label: "Nature numbered style" },
						{ value: "apa", label: "APA author-year" },
					],
				},
			],
		},
		response: {
			kind: "answer",
			answers: { q1: { values: ["nature"] } },
		},
	});
	fake.pi.events.emit(ASK_USER_ANSWERED_TOPIC, evt);

	await vi.waitFor(() => expect(applyEntry).toHaveBeenCalledTimes(1));
	await vi.waitFor(() => expect(synced).toHaveLength(1));
	expect(fake.appended).toHaveLength(0);
});

function setupHostWithVectorAndSync() {
	const root = tempDir("harness-conflict-vec-");
	const [agentDir, projA, projB] = [join(root, "agent"), join(root, "projA"), join(root, "projB")];
	for (const d of [agentDir, projA, projB]) mkdirSync(d, { recursive: true });
	const syncBus = new MemorySyncBus(undefined, { agentDir });
	const peerBus = new MemorySyncBus(undefined, { agentDir });
	const cache = new MemoryVectorCache(agentDir);
	cache.upsert({
		entryKey: buildMemoryVectorKey("global", "", "user_pref.md"),
		layer: "global",
		projectHash: "",
		file: "user_pref.md",
		contentHash: "h1",
		fingerprint: "fp1",
		vector: new Float32Array(384).fill(0.5),
	});
	const host = new HarnessHost({ roots: () => [], agentDir: () => agentDir, keyProtector: () => undefined });
	host.setMemorySyncBus(syncBus);
	host.setMemoryVectorCache(cache);
	return { agentDir, projA, projB, peerBus, host };
}

it("P2-C, P3-B & P1-A: persists drone:memory-conflict/v1, serves memoryVectorLookup, and polls external sync", async () => {
	const { agentDir, projA, projB, peerBus, host } = setupHostWithVectorAndSync();
	try {
		const fake = createFakePi();
		const synced: unknown[] = [];
		fake.pi.events.on(MEMORY_LEDGER_CHANGED_TOPIC, (p) => synced.push(p));
		(makeHarnessExtension(host.deps(), "main") as { factory: (api: never) => void }).factory(
			fake.pi as never,
		);
		fake.emitHook("session_start", {}, fakeCtx("sess-c1", projA, true));

		const lookupReq: { v: 1; vectorLookup?: (entries: unknown[]) => ReadonlyMap<string, Float32Array> } = {
			v: 1,
		};
		fake.pi.events.emit(MEMORY_VECTOR_LOOKUP_CHANNEL, lookupReq);
		expect(
			lookupReq
				.vectorLookup?.([{ id: "m1", layer: "global", file: "user_pref.md" }])
				?.get("global:user_pref.md")?.length,
		).toBe(384);

		fake.pi.events.emit(MEMORY_CONFLICT_CHANNEL, {
			v: 1,
			layer: "project",
			projectCwd: projA,
			reason: "touches_locked_rule",
			existingId: "cp_12345678",
			existingText: "Use Okabe-Ito palette",
			existingLocked: true,
			candidateText: "Switch to rainbow palette with key sk-proj-1234567890abcdefghijklmnop",
			candidateOrigin: "auto_chat",
		});
		fake.pi.events.emit(MEMORY_CONFLICT_CHANNEL, {
			v: 1,
			layer: "project",
			projectCwd: projB,
			reason: "touches_locked_rule",
			existingText: "Rule B",
			candidateText: "Forged B",
		});

		await vi.waitFor(() => expect(listMemoryConflicts(agentDir)).toHaveLength(1));
		expect(listMemoryConflicts(agentDir)[0]?.candidateText).not.toContain("sk-proj-1234567890");
		await vi.waitFor(() => expect(synced.length).toBeGreaterThanOrEqual(1));

		const beforeCount = synced.length;
		peerBus.publishChange({ scope: "project", projectCwd: projA, kind: "add", deltaSummary: "Peer write" });
		fake.emitHook("before_agent_start", {}, fakeCtx("sess-c1", projA, true));
		expect(synced.length).toBe(beforeCount + 1);

		fake.emitHook("session_shutdown", {}, fakeCtx("sess-c1", projA, true));
		fake.pi.events.emit(MEMORY_CONFLICT_CHANNEL, {
			v: 1,
			layer: "global",
			reason: "touches_locked_rule",
			existingText: "After shutdown",
			candidateText: "Should not persist after shutdown",
		});
		await new Promise((r) => setTimeout(r, 30));
		expect(listMemoryConflicts(agentDir)).toHaveLength(1);
	} finally {
		host.disposeMemoryVectorCache();
	}
});
