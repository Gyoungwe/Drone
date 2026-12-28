import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AskGate } from "../session/ask-gate";
import { DurableInbox, forgetInbox, inboxFor } from "../session/durable-inbox";
import { SessionRegistry } from "../session/registry";
import type { SessionTraces } from "../session/traces";
import type { EventBus } from "../session-engine/sdk";
import { ApprovalService } from "./approvals";
import { closeSessionOnHost, disposeSessionHost } from "./session-composition";
import { type SessionConstructionHost, SessionConstructionService } from "./session-construction";
import { type SessionControlHost, SessionControlService } from "./session-control";
import type { SessionHost } from "./session-host";
import { SessionLifecycleService } from "./session-lifecycle";
import { SessionPermissionService } from "./session-permissions";

const tempDirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-session-cleanup-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function buildFailingConstructionFixture() {
	const registry = new SessionRegistry();
	const sessionTools = new Map();
	const askGates = new Map<string, Set<AskGate>>();
	const activeEventBuses = new Set<EventBus>();
	const bus = { emit: vi.fn(), on: vi.fn() } as unknown as EventBus;
	activeEventBuses.add(bus);
	const tracesStop = vi.fn(async () => undefined);
	const engineDispose = vi.fn(async () => undefined);
	const fakeSession = {
		sessionId: "sess-fail",
		sessionFile: undefined,
		sessionManager: { getSessionDir: () => "/tmp" },
		subscribe: vi.fn(() => vi.fn()),
		bindExtensions: vi.fn(async () => {
			throw new Error("bindExtensions boom");
		}),
		getAllTools: vi.fn(() => []),
		getActiveToolNames: vi.fn(() => []),
		setActiveToolsByName: vi.fn(),
	} as unknown as AgentSession;
	const host: SessionConstructionHost = {
		options: { permissionGates: false },
		sessionEngine: { create: vi.fn(async () => ({ session: fakeSession })), dispose: engineDispose } as never,
		registry,
		approvals: new ApprovalService({}),
		sessionPermissions: new SessionPermissionService(),
		sessionTools,
		askGates,
		activeEventBuses,
		traces: { start: vi.fn(async () => undefined), stop: tracesStop } as unknown as SessionTraces,
		storage: { registerDiscoveredRoot: vi.fn() },
		projectLoader: {
			load: vi.fn(async () => ({
				settingsManager: {},
				resourceLoader: {
					getExtensions: () => ({ extensions: [] }),
					getSkills: () => ({ skills: [] }),
					getPrompts: () => ({ prompts: [] }),
					getThemes: () => ({ themes: [] }),
				},
				eventBus: bus,
			})),
		} as never,
		packageVersions: { withSelection: async <T>(fn: () => Promise<T>) => fn() } as never,
		harness: { deps: () => ({}), bundled: () => [] } as never,
		getModelRuntime: vi.fn(async () => ({ getModel: () => undefined }) as never),
		sessionExtensionDependencies: vi.fn(() => ({ customTools: [] }) as never),
		registerAskGate: (id, gate) => {
			const set = askGates.get(id) ?? new Set<AskGate>();
			set.add(gate);
			askGates.set(id, set);
		},
		dispatchAskRequest: vi.fn(() => false),
		emitEvent: vi.fn(),
		toMetaOrThrow: vi.fn(),
	};
	return {
		host,
		registry,
		sessionTools,
		askGates,
		activeEventBuses,
		bus,
		tracesStop,
		engineDispose,
		fakeSession,
	};
}

describe("session cleanup & preflight rollback", () => {
	it("removes session eventBus from activeEventBuses on closeSessionOnHost", async () => {
		const registry = new SessionRegistry();
		const activeEventBuses = new Set<EventBus>();
		const bus = { emit: vi.fn(), on: vi.fn() } as unknown as EventBus;
		activeEventBuses.add(bus);
		const session = { sessionId: "sess-1", sessionFile: undefined } as unknown as AgentSession;
		registry.add({ session, cwd: "/tmp", eventBus: bus, unsubscribe: vi.fn() });
		const host = {
			registry,
			activeEventBuses,
			modelWait: { cleanup: vi.fn() },
			lifecycle: new SessionLifecycleService(registry, { dispose: vi.fn(async () => undefined) } as never),
			recovery: { forget: vi.fn() },
			approvals: { remove: vi.fn() },
			askGates: new Map<string, Set<AskGate>>(),
			sessionPermissions: { remove: vi.fn() },
			sessionTools: new Map(),
			streamGuard: { cleanup: vi.fn() },
			eventRates: { delete: vi.fn() },
			control: { forgetSession: vi.fn() },
			traces: { stop: vi.fn(async () => undefined) },
		} as unknown as SessionHost;

		await closeSessionOnHost(host, "sess-1");
		expect(activeEventBuses.has(bus)).toBe(false);
	});

	it("cleans up all resources when bindExtensions throws during session construction", async () => {
		const fx = buildFailingConstructionFixture();
		const service = new SessionConstructionService(fx.host);
		await expect(service.createSession({ cwd: "/tmp" })).rejects.toThrow("bindExtensions boom");
		expect(fx.registry.has("sess-fail")).toBe(false);
		expect(fx.sessionTools.has("sess-fail")).toBe(false);
		expect(fx.askGates.has("sess-fail")).toBe(false);
		expect(fx.activeEventBuses.has(fx.bus)).toBe(false);
		expect(fx.tracesStop).toHaveBeenCalledWith("sess-fail");
		expect(fx.engineDispose).toHaveBeenCalledWith(fx.fakeSession);
	});
});

function buildDisposeHostFixture(
	sessionEngine: { dispose: () => Promise<void>; disposeModelRuntime: () => Promise<void> },
	registry = new SessionRegistry(),
) {
	const knowledgeDispose = vi.fn(async () => undefined);
	const runtimeDispose = vi.fn(async () => undefined);
	const tracesDisposeAll = vi.fn();
	const host = {
		registry,
		modelWait: { dispose: vi.fn() },
		sessionEngine,
		harness: { knowledge: { dispose: knowledgeDispose } },
		getEventService: () => ({ clear: vi.fn() }),
		approvals: { dispose: vi.fn() },
		askGates: new Map<string, Set<AskGate>>(),
		sessionPermissions: { dispose: vi.fn() },
		askHandlers: new Map(),
		trustHandlers: new Map(),
		askResolvedHandlers: new Map(),
		loginHandlers: new Map(),
		activeEventBuses: new Set(),
		projectTrust: { dispose: vi.fn() },
		traces: { disposeAll: tracesDisposeAll },
		runtime: { dispose: runtimeDispose },
	} as unknown as SessionHost;
	return { host, knowledgeDispose, runtimeDispose, tracesDisposeAll };
}

describe("disposeSessionHost ModelRuntime resilience", () => {
	it("continues remaining host cleanup when disposeModelRuntime throws during disposeSessionHost", async () => {
		const disposeModelRuntime = vi.fn(async () => {
			throw new Error("credential settle failed");
		});
		const fx = buildDisposeHostFixture({ dispose: vi.fn(async () => undefined), disposeModelRuntime });

		await expect(disposeSessionHost(fx.host)).resolves.toBeUndefined();
		expect(disposeModelRuntime).toHaveBeenCalledOnce();
		expect(fx.knowledgeDispose).toHaveBeenCalledOnce();
		expect(fx.tracesDisposeAll).toHaveBeenCalledOnce();
		expect(fx.runtimeDispose).toHaveBeenCalledOnce();
	});

	it("still retires ModelRuntime and finishes host cleanup when registry.disposeAll rejects", async () => {
		const registry = new SessionRegistry();
		const session = { sessionId: "sess-err", sessionFile: undefined } as unknown as AgentSession;
		registry.add({ session, cwd: "/tmp", unsubscribe: vi.fn() });
		const disposeModelRuntime = vi.fn(async () => undefined);
		const fx = buildDisposeHostFixture(
			{
				dispose: vi.fn(async () => {
					throw new Error("session dispose boom");
				}),
				disposeModelRuntime,
			},
			registry,
		);

		await expect(disposeSessionHost(fx.host)).rejects.toThrow("Session shutdown failed");
		expect(disposeModelRuntime).toHaveBeenCalledOnce();
		expect(fx.runtimeDispose).toHaveBeenCalledOnce();
	});
});

describe("SessionControlService model selection", () => {
	it("emits a live transcript model-selection event only after a successful change", async () => {
		const previousModel = { provider: "anthropic", id: "claude-sonnet" };
		const nextModel = { provider: "openai", id: "gpt-4o" } as never;
		const session = { model: previousModel } as unknown as AgentSession;
		const controlHost: SessionControlHost = {
			sessionEngine: { setModel: vi.fn(async () => undefined) } as never,
			recovery: { isRecovering: () => false } as never,
			modelWait: { cleanup: vi.fn() } as never,
			eventRates: { prune: vi.fn(), snapshot: vi.fn(() => new Map()) } as never,
			registry: new SessionRegistry(),
			getModelRuntime: vi.fn(async () => ({ getModel: () => nextModel }) as never),
			requireSession: () => ({ session, readOnly: false }) as never,
			emitEvent: vi.fn(),
			log: { info: vi.fn() },
		};
		const control = new SessionControlService(controlHost);

		await control.setModel("sess-model", "openai", "gpt-4o");
		expect(controlHost.emitEvent).toHaveBeenCalledWith("sess-model", {
			type: "model_select",
			model: { id: "gpt-4o", provider: "openai" },
			source: "set",
		});
	});
});

describe("DurableInbox preflight rollback", () => {
	it("rolls back DurableInbox when sessionEngine.prompt fails during preflight", async () => {
		const dir = tempDir();
		const sessionFile = join(dir, "sessions", "proj", "s1.jsonl");
		forgetInbox(sessionFile);
		let failFirst = true;
		const session = {
			sessionId: "sess-p",
			sessionFile,
			isStreaming: true,
			extensionRunner: { getCommand: () => undefined },
			getSteeringMessages: () => [],
			getFollowUpMessages: () => [],
		} as unknown as AgentSession;
		const controlHost: SessionControlHost = {
			sessionEngine: {
				prompt: vi.fn(async (_s, _text, opts?: { preflightResult?: (d: string) => void }) => {
					if (failFirst) {
						failFirst = false;
						throw new Error("No API key configured");
					}
					opts?.preflightResult?.("queued");
				}),
			} as never,
			recovery: { isRecovering: () => false } as never,
			modelWait: { cleanup: vi.fn() } as never,
			eventRates: { prune: vi.fn(), snapshot: vi.fn(() => new Map()) } as never,
			registry: new SessionRegistry(),
			getModelRuntime: vi.fn() as never,
			requireSession: () => ({ session, cwd: dir, unsubscribe: vi.fn() }),
			emitEvent: vi.fn(),
			log: { info: vi.fn() },
		};
		const control = new SessionControlService(controlHost);

		await expect(control.prompt("sess-p", "hello", undefined, "req-1")).rejects.toThrow(
			"No API key configured",
		);
		expect(inboxFor(sessionFile).pending()).toEqual([]);

		const receipt = await control.prompt("sess-p", "hello", undefined, "req-1");
		expect(receipt).toEqual({ kind: "queued" });
		expect(controlHost.sessionEngine.prompt).toHaveBeenCalledTimes(2);
		expect(
			inboxFor(sessionFile)
				.pending()
				.map((i) => i.requestId),
		).toEqual(["req-1"]);
		forgetInbox(sessionFile);
	});

	it("rollback removes only the latest matching entry without deleting earlier queued items of the same text", () => {
		const dir = tempDir();
		let clock = 1_000;
		const inbox = new DurableInbox(join(dir, "multi.inbox.json"), () => clock);

		// First "continue" queued at t=1000
		expect(inbox.accept("continue", undefined, true)).toBe(true);
		// Second "continue" after dedup window (>10s) queued at t=15000, then rolled back on preflight error
		clock = 15_000;
		expect(inbox.accept("continue", undefined, true)).toBe(true);
		expect(inbox.pending()).toHaveLength(2);

		inbox.rollback("continue", undefined, true);
		expect(inbox.pending()).toHaveLength(1);
		expect(inbox.pending()[0]?.ts).toBe(1_000);
	});
});
