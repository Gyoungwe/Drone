import { CHILD_WAKEUP_CUSTOM_TYPE, type PromptReceipt } from "@drone/shared";
import { expect, it, vi } from "vitest";
import { PendingQueueCoordinator, QUEUE_FULL_MESSAGE } from "../session/pending-queue";
import type { RegisteredSession } from "../session/registry";
import { SessionRegistry } from "../session/registry";
import { LiveChildSessionControl } from "./live-child-session-control";
import { buildSessionExtensionDeps } from "./session-composition";
import type { SessionControlHost } from "./session-control";
import { SessionControlService } from "./session-control";
import type { SessionHost } from "./session-host";

function makeEntry(overrides: Partial<RegisteredSession> = {}): RegisteredSession {
	const session = { sessionId: "child-1" } as RegisteredSession["session"];
	return {
		session,
		unsubscribe: () => undefined,
		cwd: "/project",
		sessionKind: "subagent",
		parentSessionId: "parent-1",
		botName: "analysis",
		runId: "run-1",
		...overrides,
	};
}

it("serializes parent and user writes through the same child writer and rejects cross-parent access", async () => {
	const registry = new SessionRegistry();
	registry.addLiveSubagent(makeEntry());
	const started: Array<{ text: string; mode: string; resolve: (receipt: PromptReceipt) => void }> = [];
	const host = {
		registry,
		requireSession: (sessionId: string) => {
			const entry = registry.get(sessionId);
			if (!entry) throw new Error("missing");
			return entry;
		},
	};
	const control = new LiveChildSessionControl(
		host,
		(_sessionId, text, mode) => new Promise((resolve) => started.push({ text, mode, resolve })),
	);
	const parentWrite = control.send("child-1", "parent-1", "parent update", "steer", "parent");
	await vi.waitFor(() => expect(started).toHaveLength(1));
	const userWrite = control.send("child-1", "parent-1", "user update", "followUp", "user");
	await Promise.resolve();
	expect(started).toHaveLength(1);
	started[0]?.resolve({ kind: "agent" });
	await parentWrite;
	await vi.waitFor(() => expect(started).toHaveLength(2));
	started[1]?.resolve({ kind: "queued" });
	await userWrite;
	expect(started.map(({ text, mode }) => [text, mode])).toEqual([
		["[parent steer] parent update", "steer"],
		["[user followUp] user update", "followUp"],
	]);
	await expect(control.send("child-1", "parent-2", "cross project", "steer", "user")).rejects.toThrow(
		"Parent session does not own this child session",
	);
	expect(started).toHaveLength(2);
});

it("refuses messages to a child after an explicit stop", async () => {
	const registry = new SessionRegistry();
	registry.addLiveSubagent(makeEntry({ wakeupSuppressed: true }));
	const control = new LiveChildSessionControl(
		{
			registry,
			requireSession: (sessionId) => {
				const entry = registry.get(sessionId);
				if (!entry) throw new Error(`missing child session: ${sessionId}`);
				return entry;
			},
		},
		async () => ({ kind: "agent" }),
	);
	await expect(control.send("child-1", "parent-1", "resume", "followUp", "user")).rejects.toThrow(
		"Child session is stopped",
	);
});

it("serializes child stop with writes and rejects writes queued behind the stop", async () => {
	const registry = new SessionRegistry();
	registry.addLiveSubagent(makeEntry());
	const started: Array<{ resolve: (receipt: PromptReceipt) => void }> = [];
	const control = new LiveChildSessionControl(
		{
			registry,
			requireSession: (sessionId) => registry.get(sessionId) ?? failMissingSession(),
		},
		async () => new Promise((resolve) => started.push({ resolve })),
	);
	const first = control.send("child-1", "parent-1", "before stop", "followUp", "user");
	await vi.waitFor(() => expect(started).toHaveLength(1));
	let stopped = false;
	const stop = control.stop("child-1", "parent-1", async () => {
		stopped = true;
	});
	const afterStop = control.send("child-1", "parent-1", "after stop", "followUp", "user");
	const rejected = expect(afterStop).rejects.toThrow("Child session is stopped");
	started[0]?.resolve({ kind: "agent" });
	await first;
	await stop;
	await rejected;
	expect(stopped).toBe(true);
	expect(started).toHaveLength(1);
});

it("rejects queued child writes if the registered parent becomes read-only", async () => {
	const registry = new SessionRegistry();
	const parentEntry: RegisteredSession = {
		session: { sessionId: "parent-1" } as RegisteredSession["session"],
		unsubscribe: () => undefined,
		cwd: "/project",
		sessionKind: "main",
	};
	registry.add(parentEntry);
	registry.addLiveSubagent(makeEntry());
	const started: Array<{ resolve: (receipt: PromptReceipt) => void }> = [];
	const control = new LiveChildSessionControl(
		{
			registry,
			requireSession: (sessionId) => registry.get(sessionId) ?? failMissingSession(),
		},
		async () => new Promise((resolve) => started.push({ resolve })),
	);
	const first = control.send("child-1", "parent-1", "before readonly", "followUp", "user");
	await vi.waitFor(() => expect(started).toHaveLength(1));
	const second = control.send("child-1", "parent-1", "after readonly", "followUp", "user");
	const rejected = expect(second).rejects.toThrow("Parent session is read-only");
	parentEntry.readOnly = true;
	started[0]?.resolve({ kind: "agent" });
	await first;
	await rejected;
	expect(started).toHaveLength(1);
});

it("enforces the three-message queue for child controls and uses followUp for parent wakeups", async () => {
	const fixture = makeSessionControlFixture(true);
	const sent = await Promise.all(
		Array.from({ length: 3 }, (_, index) =>
			fixture.service.sendChildMessage("child-1", "parent-1", `message ${index}`, "steer", "parent"),
		),
	);
	expect(sent).toEqual(Array.from({ length: 3 }, () => ({ kind: "queued" })));
	expect(fixture.pendingQueue.count("child-1")).toBe(3);
	await expect(fixture.service.prompt("child-1", "bypass")).rejects.toThrow(
		"Use sendSubagentMessage with the parent session id to control a pi-bots child",
	);
	await expect(fixture.service.command("child-1", "bypass")).rejects.toThrow(
		"Use the subagent session controls for this child session",
	);
	await expect(
		fixture.service.sendChildMessage("child-1", "parent-1", "overflow", "steer", "user"),
	).rejects.toThrow(QUEUE_FULL_MESSAGE);

	const parent = makeSession("parent-1", true);
	fixture.registry.add({ session: parent, cwd: "/project", unsubscribe: () => undefined });
	await expect(fixture.service.enqueueParentWakeup("parent-1", "run-1:4", "Child completed")).resolves.toBe(
		true,
	);
	expect(fixture.customMessages).toHaveLength(1);
	expect(fixture.customMessages[0]).toMatchObject({
		message: {
			customType: CHILD_WAKEUP_CUSTOM_TYPE,
			display: false,
			content: "Child completed",
			details: { v: 1, key: "run-1:4", kind: "single", runId: "run-1" },
		},
		options: { triggerTurn: true, deliverAs: "followUp" },
	});
	expect(fixture.pendingQueue.count("parent-1")).toBe(0);
});

it("wakes an idle parent and does not revive one suppressed by abort", async () => {
	const fixture = makeSessionControlFixture(false);
	const parent = makeSession("parent-1", false);
	fixture.registry.add({ session: parent, cwd: "/project", unsubscribe: () => undefined });
	await expect(fixture.service.enqueueParentWakeup("parent-1", "run-1:4", "Child completed")).resolves.toBe(
		true,
	);
	expect(fixture.customMessages).toHaveLength(1);
	expect(fixture.customMessages[0]?.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	expect(fixture.streamingBehaviors).toEqual([]);
	expect(fixture.pendingQueue.count("parent-1")).toBe(0);

	const stopped = makeSession("stopped-parent", false);
	fixture.registry.add({
		session: stopped,
		cwd: "/project",
		unsubscribe: () => undefined,
	});
	await fixture.service.abort("stopped-parent");
	expect(fixture.registry.get("stopped-parent")?.wakeupSuppressed).toBe(true);
	await expect(
		fixture.service.enqueueParentWakeup("stopped-parent", "run-2:1", "Do not restart"),
	).resolves.toBe(false);
	expect(fixture.customMessages).toHaveLength(1);
});

function makeSession(sessionId: string, isStreaming: boolean): RegisteredSession["session"] {
	const session = { sessionId } as RegisteredSession["session"];
	Object.assign(session, {
		isStreaming,
		extensionRunner: { getCommand: () => undefined },
		getSteeringMessages: () => [],
		getFollowUpMessages: () => [],
	});
	return session;
}

function makeSessionControlFixture(isStreaming: boolean) {
	const registry = new SessionRegistry();
	const child = makeSession("child-1", isStreaming);
	registry.addLiveSubagent(makeEntry({ session: child }));
	const streamingBehaviors: string[] = [];
	const customMessages: Array<{ message: unknown; options: unknown }> = [];
	const pendingQueue = new PendingQueueCoordinator<RegisteredSession["session"]>({
		clearQueue: () => ({ steering: [], followUp: [] }),
		steer: async () => undefined,
		followUp: async () => undefined,
		emitEvent: () => undefined,
	});
	const host: SessionControlHost = {
		sessionEngine: {
			abort: vi.fn(async () => undefined),
			prompt: vi.fn(async (_session, _text, options) => {
				streamingBehaviors.push(options?.streamingBehavior ?? "followUp");
				options?.preflightResult?.(isStreaming ? "queued" : "started");
			}),
			sendCustomMessage: vi.fn(async (_session, message, options) => {
				customMessages.push({ message, options });
			}),
		} as never,
		recovery: { isRecovering: () => false } as never,
		modelWait: { cleanup: vi.fn() } as never,
		eventRates: { prune: vi.fn(), snapshot: vi.fn(() => new Map()) } as never,
		registry,
		pendingQueue,
		getModelRuntime: vi.fn() as never,
		requireSession: (sessionId) => registry.get(sessionId) ?? failMissingSession(),
		emitEvent: vi.fn(),
		log: { info: vi.fn() },
	};
	return {
		registry,
		pendingQueue,
		service: new SessionControlService(host),
		streamingBehaviors,
		customMessages,
	};
}

function failMissingSession(): never {
	throw new Error("missing");
}

it("delivers each parent wakeup once when wakeups and settled flushes overlap", async () => {
	const registry = new SessionRegistry();
	registry.add({ session: makeSession("parent-1", false), cwd: "/project", unsubscribe: () => undefined });
	const started: Array<{ text: string; resolve: (receipt: PromptReceipt) => void }> = [];
	const control = new LiveChildSessionControl(
		{ registry, requireSession: (sessionId) => registry.get(sessionId) ?? failMissingSession() },
		(_sessionId, text) => new Promise((resolve) => started.push({ text, resolve })),
	);
	const first = control.enqueueWakeup("parent-1", "run-a:1", "A settled");
	await vi.waitFor(() => expect(started).toHaveLength(1));
	const second = control.enqueueWakeup("parent-1", "run-b:1", "B settled");
	const settledFlush = control.flushWakeups("parent-1");
	await Promise.resolve();
	expect(started.map(({ text }) => text)).toEqual(["A settled"]);
	started[0]?.resolve({ kind: "agent" });
	await vi.waitFor(() => expect(started).toHaveLength(2));
	started[1]?.resolve({ kind: "queued" });
	await Promise.all([first, second, settledFlush]);
	expect(started.map(({ text }) => text)).toEqual(["A settled", "B settled"]);
});

it("retries idle parent wakeups with backoff after transient errors and clears timers on forget", async () => {
	const registry = new SessionRegistry();
	registry.add({ session: makeSession("parent-1", false), cwd: "/project", unsubscribe: () => undefined });
	let attempts = 0;
	const control = new LiveChildSessionControl(
		{ registry, requireSession: (sessionId) => registry.get(sessionId) ?? failMissingSession() },
		async () => {
			attempts += 1;
			if (attempts < 3) throw new Error("transient host busy");
			return { kind: "agent" };
		},
		{ wakeupRetryDelaysMs: [5, 10, 20] },
	);
	await expect(control.enqueueWakeup("parent-1", "run-retry:1", "Retry wakeup")).resolves.toBe(true);
	await vi.waitFor(() => expect(attempts).toBe(3));

	// Forget cancels any scheduled retry timer.
	let cancelledAttempts = 0;
	const cancelControl = new LiveChildSessionControl(
		{ registry, requireSession: (sessionId) => registry.get(sessionId) ?? failMissingSession() },
		async () => {
			cancelledAttempts += 1;
			throw new Error("always fails");
		},
		{ wakeupRetryDelaysMs: [40, 80, 120] },
	);
	await cancelControl.enqueueWakeup("parent-1", "run-cancel:1", "Will be forgotten");
	expect(cancelledAttempts).toBe(1);
	cancelControl.forget("parent-1");
	await new Promise((resolve) => setTimeout(resolve, 70));
	expect(cancelledAttempts).toBe(1);
});

it("reopens a persisted offline main parent session before enqueuing wakeup", async () => {
	const registry = new SessionRegistry();
	const enqueueParentWakeup = vi.fn(async () => true);
	const openSession = vi.fn(async () => {
		registry.add({
			session: makeSession("parent-offline", false),
			cwd: "/project",
			unsubscribe: () => undefined,
		});
		return { sessionId: "parent-offline", cwd: "/project", active: true, messageCount: 1, createdAt: 1 };
	});
	const host = {
		options: {},
		registry,
		activeEventBuses: new Set(),
		liveSubagents: new Map(),
		control: { enqueueParentWakeup },
		listAllSessions: vi.fn(async () => [
			{
				sessionId: "parent-offline",
				sessionFile: "/tmp/parent-offline.jsonl",
				cwd: "/project",
				active: false,
				messageCount: 1,
				createdAt: 1,
			},
			{
				sessionId: "parent-archived",
				sessionFile: "/tmp/parent-archived.jsonl",
				archived: true,
				cwd: "/project",
				active: false,
				messageCount: 1,
				createdAt: 1,
			},
		]),
		openSession,
		models: { getSubagentModel: vi.fn(), getSubagentThinking: vi.fn(), getSummaryModel: vi.fn() },
		projectTrust: { read: () => ({ trusted: true }) },
		getModelRuntime: vi.fn(),
		emitEvent: vi.fn(),
	} as unknown as SessionHost & { readonly activeEventBuses: Set<never> };

	const deps = buildSessionExtensionDeps(
		host,
		() => "default",
		() => undefined,
	);
	await expect(deps.wakeParentSession?.("parent-offline", "run-1:1", "Child settled")).resolves.toBe(true);
	expect(openSession).toHaveBeenCalledWith("/tmp/parent-offline.jsonl");
	expect(enqueueParentWakeup).toHaveBeenCalledWith("parent-offline", "run-1:1", "Child settled");
	await expect(deps.wakeParentSession?.("parent-archived", "run-2:1", "Skip archived")).resolves.toBe(false);
	expect(openSession).toHaveBeenCalledTimes(1);
});
