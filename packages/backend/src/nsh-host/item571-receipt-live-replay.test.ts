import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@drone/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { BotHostRuntime } from "../bots/host-runtime";
import type { BackendServices } from "../create-backend";
import { PI_BOTS_EVENTS } from "../extensions/pi-bots-events";
import type { PiBotsHandoffRecord, PiBotsRunRecord, PiBotsStoreLibrary } from "../extensions/pi-bots-store";
import { attachPiBotsRunLifecycle } from "../extensions/pi-bots-wakeup";
import { readSessionMessagesFromContent } from "../session/messages";
import { SessionRegistry } from "../session/registry";
import { mapSessionMessages } from "./conversation-trace";
import { bridgeBackendEvents } from "./events-bridge";
import type { DroneEvent } from "./types";

const noop = () => undefined;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

interface MockEntry {
	id: string;
	parentId: string | null;
	type: string;
	timestamp: string;
	customType?: string;
	data?: unknown;
	message?: Record<string, unknown>;
}

function createManager(initial: MockEntry[]) {
	const entries = [...initial];
	let seq = entries.length + 1;
	return {
		getEntries: () => [...entries],
		getBranch: () => [...entries],
		appendCustomEntry: (customType: string, data: unknown) => {
			const id = `entry-${seq++}`;
			entries.push({
				id,
				parentId: entries.at(-1)?.id ?? null,
				type: "custom",
				customType,
				data,
				timestamp: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
			});
			return id;
		},
		toJsonl: (sessionId: string, cwd: string) =>
			[
				JSON.stringify({ type: "session", id: sessionId, cwd, timestamp: "2026-12-23T01:00:00.000Z" }),
				...entries.map((e) => JSON.stringify(e)),
			].join("\n"),
	};
}

function createBus() {
	const handlers = new Map<string, Set<(payload: unknown) => void>>();
	return {
		on(topic: string, fn: (payload: unknown) => void) {
			const set = handlers.get(topic) ?? new Set();
			set.add(fn);
			handlers.set(topic, set);
			return () => set.delete(fn);
		},
		emit(topic: string, payload: unknown) {
			for (const fn of handlers.get(topic) ?? []) fn(payload);
		},
	};
}

function tryFileSymlink(target: string, linkPath: string): boolean {
	try {
		symlinkSync(target, linkPath);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (process.platform === "win32" && (code === "EPERM" || code === "ENOTSUP" || code === "EACCES")) {
			return false;
		}
		throw error;
	}
}

function seedArtifactsAndEnvelope(agentDir: string, projectDir: string, reportTs: string) {
	const outsideDir = makeTempDir("drone-receipt-outside-");
	mkdirSync(join(agentDir, "pi-bots", "handoffs"), { recursive: true });
	mkdirSync(join(projectDir, "reports"), { recursive: true });
	writeFileSync(join(projectDir, "reports", "result.md"), "# Result\n", "utf8");
	writeFileSync(join(projectDir, ".env"), "SECRET=1\n", "utf8");
	writeFileSync(join(outsideDir, "secret.txt"), "top-secret\n", "utf8");
	tryFileSymlink(join(outsideDir, "secret.txt"), join(projectDir, "reports", "escape.txt"));
	symlinkSync(outsideDir, join(projectDir, "reports", "escape-dir"), "junction");
	writeFileSync(
		join(agentDir, "pi-bots", "messages.json"),
		JSON.stringify({
			v: 2,
			messages: [
				{
					id: "msg-env-1",
					version: 2,
					kind: "done",
					from: "stats-bot",
					to: "main",
					subject: "stats-bot report (succeeded)",
					summary: "回归分析完成，R2=0.94",
					body: "完整正文\u202e含 sk-1234567890abcdefghijklmnop 密钥",
					outcome: "succeeded",
					verdict: "pass",
					createdAt: reportTs,
				},
			],
		}),
		"utf8",
	);
}

function makeRunAndHandoff(projectDir: string, dispatchTs: string, reportTs: string) {
	const run: PiBotsRunRecord = {
		v: 1,
		runId: "run-alpha",
		rootRunId: "run-alpha",
		dispatchId: "disp-alpha",
		sessionId: "child-alpha",
		parentSessionId: "parent-1",
		state: "finished",
		status: "completed",
		outcome: "succeeded",
		revision: 3,
		from: "main",
		to: "stats-bot",
		depth: 1,
		round: 1,
		verdict: "pass",
		handoffId: "ho-alpha",
		cwd: projectDir,
		task: "Run regression analysis",
		summary: "短期摘要",
		tokenUsage: 100,
		startedAt: dispatchTs,
		finishedAt: "2026-12-23T01:05:01.000Z",
	};
	const handoff: PiBotsHandoffRecord = {
		v: 2,
		id: "ho-alpha",
		runId: "run-alpha",
		rootRunId: "run-alpha",
		dispatchId: "disp-alpha",
		sessionId: "child-alpha",
		botId: "stats-bot",
		isReview: false,
		bundledReview: false,
		verdict: "pass",
		outcome: "succeeded",
		reportSource: "child",
		summary: "回归分析完成，R2=0.94",
		artifacts: [
			{ path: "reports/result.md", kind: "report", summary: "主报告" },
			{ path: "../secret.txt" },
			{ path: ".env" },
			{ path: "reports/escape.txt" },
			{ path: "reports/escape-dir/secret.txt" },
			{ path: "https://evil.example/a.md" },
		],
		evidence: [],
		findings: [],
		droppedWithoutEvidence: 0,
		candidates: [],
		reviewedFiles: [],
		signed: true,
		signature: "sig-ok",
		createdAt: reportTs,
	};
	return { run, handoff };
}

function createLiveHarness() {
	const agentDir = makeTempDir("drone-receipt-agent-");
	const projectDir = makeTempDir("drone-receipt-proj-");
	const dispatchTs = "2026-12-23T01:00:00.000Z";
	const reportTs = "2026-12-23T01:05:00.000Z";
	seedArtifactsAndEnvelope(agentDir, projectDir, reportTs);
	const { run, handoff } = makeRunAndHandoff(projectDir, dispatchTs, reportTs);
	const manager = createManager([
		{
			id: "u-1",
			parentId: null,
			type: "message",
			timestamp: dispatchTs,
			message: { role: "user", content: "跑回归", timestamp: Date.parse(dispatchTs) },
		},
		{
			id: "a-1",
			parentId: "u-1",
			type: "message",
			timestamp: dispatchTs,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "已派发" }],
				timestamp: Date.parse(dispatchTs) + 50,
			},
		},
	]);
	const registry = new SessionRegistry();
	registry.add({
		session: { sessionId: "parent-1", sessionManager: manager } as never,
		cwd: projectDir,
		unsubscribe: noop,
	});
	const store = {
		readRunRecord: (id: string) => (id === run.runId ? run : undefined),
		readHandoff: (id: string) => (id === handoff.id ? handoff : undefined),
		readBotRoster: () => [{ id: "stats-bot", name: "统计甲" }],
	} as unknown as PiBotsStoreLibrary;
	const bots = {
		agentDir: () => agentDir,
		store: async () => store,
		signing: { ready: async () => true, verifyPayload: () => true },
	} as unknown as BotHostRuntime;
	return { agentDir, projectDir, reportTs, run, handoff, manager, registry, bots };
}

function buildWakeupJsonl(manager: ReturnType<typeof createManager>, projectDir: string) {
	const entries = manager.getEntries();
	const w1 = JSON.stringify({
		id: "w-1",
		parentId: entries.at(-1)?.id ?? null,
		type: "message",
		timestamp: "2026-12-23T01:05:02.000Z",
		message: {
			role: "user",
			content: "Child run run-alpha settled with outcome succeeded.\nbot: stats-bot",
			timestamp: Date.parse("2026-12-23T01:05:02.000Z"),
		},
	});
	const w2 = JSON.stringify({
		id: "w-2",
		parentId: "w-1",
		type: "message",
		timestamp: "2026-12-23T01:05:03.000Z",
		message: {
			role: "user",
			content: "Child run run-unprojected settled with outcome failed.\nbot: other",
			timestamp: Date.parse("2026-12-23T01:05:03.000Z"),
		},
	});
	return `${manager.toJsonl("parent-1", projectDir)}\n${w1}\n${w2}`;
}

async function emitSettledAndCapture(harness: ReturnType<typeof createLiveHarness>) {
	const { run, handoff, registry, bots } = harness;
	const bus = createBus();
	const listeners: Array<(sid: string, ev: SessionEvent) => void> = [];
	const bridged: DroneEvent[] = [];
	const detachBridge = bridgeBackendEvents(
		{
			sessions: {
				onEvent: (fn) => {
					listeners.push(fn);
					return noop;
				},
			},
		} as Partial<BackendServices>,
		(ev) => bridged.push(ev),
	);
	const wakeups: string[] = [];
	const detachLife = attachPiBotsRunLifecycle(bus as never, {
		bots,
		registry,
		boundSessionId: () => "parent-1",
		emitSessionEvent: (sid, ev) => {
			for (const fn of listeners) fn(sid, ev);
		},
		wakeParentSession: async (_sid, _key, summary) => {
			wakeups.push(summary);
			return true;
		},
	});
	const payload = {
		v: 1,
		runId: run.runId,
		dispatchId: run.dispatchId,
		sessionId: run.sessionId,
		state: "finished",
		outcome: "succeeded",
		revision: 3,
		handoffId: handoff.id,
	};
	bus.emit(PI_BOTS_EVENTS.runSettled, payload);
	await vi.waitFor(() => expect(wakeups).toHaveLength(1));
	bus.emit(PI_BOTS_EVENTS.runState, payload);
	await new Promise((r) => setTimeout(r, 20));
	detachLife();
	detachBridge();
	return bridged.find(
		(e): e is Extract<DroneEvent, { type: "subagent_handoff" }> => e.type === "subagent_handoff",
	)?.handoff.receipt;
}

it("projects identical SubBotReceipt in live stream and JSONL replay and suppresses redundant wakeup notice", async () => {
	const harness = createLiveHarness();
	const liveReceipt = await emitSettledAndCapture(harness);
	expect(liveReceipt).toMatchObject({
		parentSessionId: "parent-1",
		runId: "run-alpha",
		handoffId: "ho-alpha",
		parentMessageId: "a-1",
		botId: "stats-bot",
		botDisplayName: "统计甲",
		revision: 3,
		createdAt: Date.parse(harness.reportTs),
		outcome: "succeeded",
		verdict: "pass",
		subject: "stats-bot report (succeeded)",
		summary: "回归分析完成，R2=0.94",
		isUnreported: false,
		verification: "signed",
	});
	expect(liveReceipt?.body).not.toContain("\u202e");
	expect(liveReceipt?.body).not.toContain("sk-1234567890abcdefghijklmnop");
	expect(liveReceipt?.artifacts).toEqual([{ path: "reports/result.md", kind: "report", summary: "主报告" }]);
	expect(harness.manager.getEntries().filter((e) => e.customType === "drone:subbot-receipt/v1")).toHaveLength(
		1,
	);
	const jsonl = buildWakeupJsonl(harness.manager, harness.projectDir);
	const replayed = mapSessionMessages(readSessionMessagesFromContent(jsonl), harness.agentDir, {
		sessionId: "parent-1",
		cwd: realpathSync(harness.projectDir),
	});
	const row = replayed.find((r) => r.subagentHandoff?.receipt?.runId === "run-alpha");
	expect(row?.id).toBe(liveReceipt?.receiptKey);
	expect(row?.subagentHandoff?.receipt).toEqual(liveReceipt);
	const notices = replayed.filter((r) => r.role === "system").map((r) => r.content);
	expect(notices.some((s) => s.includes("run-alpha"))).toBe(false);
	expect(notices.some((s) => s.includes("run-unprojected"))).toBe(true);
});
