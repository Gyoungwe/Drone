import type { SessionEvent } from "@drone/shared";
import { expect, it, vi } from "vitest";
import type { RegisteredSession, SessionRegistry } from "../session/registry";
import type { AgentSession, SessionEngine } from "../session-engine/engine";
import { SessionControlService } from "./session-control";
import { SessionEventService } from "./session-events";
import { type SessionResourceHost, SessionResourceService } from "./session-resources";

interface FakeSessionState {
	sessionId: string;
	cwd: string;
	isStreaming: boolean;
	isCompacting: boolean;
}

function makeFixture(initial: FakeSessionState[]) {
	const entries = new Map<string, RegisteredSession>();
	for (const s of initial) {
		const session = {
			sessionId: s.sessionId,
			get isStreaming() {
				return s.isStreaming;
			},
			get isCompacting() {
				return s.isCompacting;
			},
		} as unknown as AgentSession;
		entries.set(s.sessionId, { session, cwd: s.cwd } as RegisteredSession);
	}
	const reload = vi.fn<() => Promise<void>>(async () => undefined);
	const log = { info: vi.fn(), warn: vi.fn() };
	const registry = {
		list: () => [...entries.values()],
		get: (id: string) => entries.get(id),
		has: (id: string) => entries.has(id),
	} as unknown as SessionRegistry;
	const host = {
		options: {},
		registry,
		sessionEngine: { reload } as unknown as SessionEngine,
		projectLoader: {} as SessionResourceHost["projectLoader"],
		requireSession: (id: string) => {
			const entry = entries.get(id);
			if (!entry) throw new Error(`Session not found: ${id}`);
			return entry;
		},
		log,
	} as unknown as SessionResourceHost;
	const service = new SessionResourceService(host);
	return { service, reload, log, entries };
}

it("defers reload while streaming and flushes exactly once after idle", async () => {
	const state: FakeSessionState = {
		sessionId: "s-1",
		cwd: "/tmp/proj",
		isStreaming: true,
		isCompacting: false,
	};
	const { service, reload } = makeFixture([state]);

	await service.reloadMcpSessions("/tmp/proj");
	expect(reload).not.toHaveBeenCalled();
	expect(service.hasPendingReload("s-1")).toBe(true);

	// Still busy -> does not flush yet and keeps pending
	expect(await service.flushPendingReload("s-1")).toBe(false);
	expect(reload).not.toHaveBeenCalled();
	expect(service.hasPendingReload("s-1")).toBe(true);

	// Compaction busy -> still does not flush
	state.isStreaming = false;
	state.isCompacting = true;
	expect(await service.flushPendingReload("s-1")).toBe(false);
	expect(reload).not.toHaveBeenCalled();

	// Idle -> flushes once and clears pending
	state.isCompacting = false;
	expect(await service.flushPendingReload("s-1")).toBe(true);
	expect(reload).toHaveBeenCalledTimes(1);
	expect(service.hasPendingReload("s-1")).toBe(false);

	// Subsequent flush is a no-op
	expect(await service.flushPendingReload("s-1")).toBe(false);
	expect(reload).toHaveBeenCalledTimes(1);
});

it("deduplicates concurrent flushPendingReload calls via re-entrancy lock", async () => {
	const state: FakeSessionState = {
		sessionId: "s-lock",
		cwd: "/tmp/proj",
		isStreaming: true,
		isCompacting: false,
	};
	const { service, reload } = makeFixture([state]);
	let releaseReload!: () => void;
	reload.mockImplementation(
		() =>
			new Promise<void>((resolve) => {
				releaseReload = resolve;
			}),
	);

	await service.reloadMcpSessions("/tmp/proj");
	state.isStreaming = false;

	const p1 = service.flushPendingReload("s-lock");
	const p2 = service.flushPendingReload("s-lock");
	expect(reload).toHaveBeenCalledTimes(1);

	releaseReload();
	expect(await Promise.all([p1, p2])).toEqual([true, true]);
	expect(reload).toHaveBeenCalledTimes(1);
});

it("logs a warning without throwing on reload failure and cleans up closed sessions", async () => {
	const s1: FakeSessionState = {
		sessionId: "s-fail",
		cwd: "/tmp/proj",
		isStreaming: true,
		isCompacting: false,
	};
	const s2: FakeSessionState = {
		sessionId: "s-closed",
		cwd: "/tmp/proj",
		isStreaming: true,
		isCompacting: false,
	};
	const { service, reload, log, entries } = makeFixture([s1, s2]);
	reload.mockRejectedValueOnce(new Error("mcp connect failed"));

	await service.reloadMcpSessions("/tmp/proj");
	s1.isStreaming = false;
	expect(await service.flushPendingReload("s-fail")).toBe(false);
	expect(log.warn).toHaveBeenCalledTimes(1);
	expect(service.hasPendingReload("s-fail")).toBe(false);

	entries.delete("s-closed");
	expect(await service.flushPendingReload("s-closed")).toBe(false);
	expect(service.hasPendingReload("s-closed")).toBe(false);
});

it("triggers onAgentEnd on agent_end and agent_settled, and awaits flush before prompt", async () => {
	const flushed: string[] = [];
	const events = new SessionEventService({
		runtime: {} as never,
		streamGuard: { inspect: () => "pass" } as never,
		eventRates: { tick: vi.fn() } as never,
		modelWait: { inspect: vi.fn() } as never,
		traces: { record: vi.fn() } as never,
		sessionTools: new Map(),
		hasSession: () => true,
		abort: async () => undefined,
		onAgentEnd: (sid) => flushed.push(sid),
		log: { info: vi.fn(), error: vi.fn() },
	});

	events.emit("s-evt", { type: "agent_end", messages: [] } as unknown as SessionEvent);
	events.emit("s-evt", { type: "agent_settled", aborted: false } as unknown as SessionEvent);
	expect(flushed).toEqual(["s-evt", "s-evt"]);

	const order: string[] = [];
	const entry = {
		session: {
			sessionId: "s-prompt",
			isStreaming: false,
			isCompacting: false,
			extensionRunner: { getCommand: () => undefined },
			getSteeringMessages: () => [],
			getFollowUpMessages: () => [],
		},
		cwd: "/tmp/proj",
	} as unknown as RegisteredSession;
	const control = new SessionControlService({
		sessionEngine: {
			prompt: vi.fn(async () => {
				order.push("engine.prompt");
			}),
		} as unknown as SessionEngine,
		recovery: { isRecovering: () => false } as never,
		modelWait: {} as never,
		eventRates: {} as never,
		registry: { get: () => entry } as unknown as SessionRegistry,
		getModelRuntime: async () => ({}) as never,
		requireSession: () => entry,
		emitEvent: vi.fn(),
		flushPendingReload: vi.fn(async () => {
			order.push("flushPendingReload");
			return true;
		}),
		log: { info: vi.fn() },
	});

	await control.prompt("s-prompt", "hello");
	expect(order).toEqual(["flushPendingReload", "engine.prompt"]);
});

it("deduplicates same (sessionId, configGeneration) reloads across batch MCP installs and refreshes all sessions for user-scope", async () => {
	const s1: FakeSessionState = {
		sessionId: "s-idle",
		cwd: "/tmp/proj-a",
		isStreaming: false,
		isCompacting: false,
	};
	const s2: FakeSessionState = {
		sessionId: "s-busy",
		cwd: "/tmp/proj-b",
		isStreaming: true,
		isCompacting: false,
	};
	const { service, reload } = makeFixture([s1, s2]);

	// Batch installing 4 MCPs at the same config generation (user-level: cwd omitted)
	await service.reloadMcpSessions(undefined, 1);
	await service.reloadMcpSessions(undefined, 1);
	await service.reloadMcpSessions(undefined, 1);
	await service.reloadMcpSessions(undefined, 1);

	// Idle session reloaded exactly once; busy session deferred once
	expect(reload).toHaveBeenCalledTimes(1);
	expect(service.hasPendingReload("s-idle")).toBe(false);
	expect(service.hasPendingReload("s-busy")).toBe(true);

	// Busy session becomes idle and flushes once for generation 1
	s2.isStreaming = false;
	expect(await service.flushPendingReload("s-busy")).toBe(true);
	expect(reload).toHaveBeenCalledTimes(2);
	expect(service.hasPendingReload("s-busy")).toBe(false);

	// Re-calling generation 1 is a no-op for both sessions
	await service.reloadMcpSessions(undefined, 1);
	expect(reload).toHaveBeenCalledTimes(2);

	// Advancing to generation 2 reloads both sessions again
	await service.reloadMcpSessions(undefined, 2);
	expect(reload).toHaveBeenCalledTimes(4);
});
