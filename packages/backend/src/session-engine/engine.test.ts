import { describe, expect, it, vi } from "vitest";
import { type AgentSession, ModelRuntime, SessionEngine } from "./engine";

describe("SessionEngine lifecycle boundary", () => {
	it("delegates session operations through the SDK boundary", async () => {
		const session = {
			dispose: vi.fn(),
			abort: vi.fn(async () => {}),
			prompt: vi.fn(async () => {}),
			clearQueue: vi.fn(() => ({ steering: ["s"], followUp: ["f"] })),
			setModel: vi.fn(async () => {}),
			setThinkingLevel: vi.fn(),
			compact: vi.fn(async () => ({ summary: "ok" })),
			reload: vi.fn(async () => {}),
			setSessionName: vi.fn(),
			exportToHtml: vi.fn(async () => "<html />"),
			exportToJsonl: vi.fn(() => "{}\n"),
		} as unknown as AgentSession;
		const engine = new SessionEngine();

		await engine.dispose(session);
		await engine.abort(session);
		await engine.prompt(session, "hello");
		expect(engine.clearQueue(session)).toEqual({ steering: ["s"], followUp: ["f"] });
		await engine.setModel(session, undefined as never);
		engine.setThinkingLevel(session, "off");
		await engine.compact(session, "short");
		await engine.reload(session);
		engine.setSessionName(session, "Demo");
		expect(await engine.exportHtml(session)).toBe("<html />");
		expect(await engine.exportJsonl(session)).toBe("{}\n");

		expect(session.dispose).toHaveBeenCalledOnce();
		expect(session.abort).toHaveBeenCalledTimes(2);
		expect(session.prompt).toHaveBeenCalledWith("hello", undefined);
		expect(session.setModel).toHaveBeenCalledOnce();
		expect(session.setThinkingLevel).toHaveBeenCalledWith("off");
		expect(session.compact).toHaveBeenCalledWith("short");
		expect(session.reload).toHaveBeenCalledOnce();
		expect(session.setSessionName).toHaveBeenCalledWith("Demo");
		expect(session.exportToHtml).toHaveBeenCalledOnce();
		expect(session.exportToJsonl).toHaveBeenCalledOnce();
	});
});

it("starts shutdown and abort together, waits before dispose and coalesces concurrent closes", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const events: string[] = [];
	const session = {
		extensionRunner: {
			onError: vi.fn(() => () => {}),
			emit: vi.fn(async (event) => {
				expect(event).toEqual({ type: "session_shutdown", reason: "quit" });
				events.push("shutdown");
				await gate;
			}),
		},
		abort: vi.fn(async () => {
			events.push("abort");
		}),
		dispose: vi.fn(() => {
			events.push("dispose");
		}),
	} as unknown as AgentSession;
	const engine = new SessionEngine();
	const a = engine.dispose(session);
	const b = engine.dispose(session);
	expect(a).toBe(b);
	await vi.waitFor(() => expect(events).toEqual(["shutdown", "abort"]));
	release();
	await Promise.all([a, b]);
	expect(events).toEqual(["shutdown", "abort", "dispose"]);
});

it("finishes every cleanup step and reports shutdown, abort and disposal failures together", async () => {
	const shutdownFailure = new Error("hook failed");
	const abortFailure = new Error("abort failed");
	const disposeFailure = new Error("dispose failed");
	const dispose = vi.fn(() => {
		throw disposeFailure;
	});
	const session = {
		extensionRunner: {
			onError: vi.fn(() => () => {}),
			emit: () => {
				throw shutdownFailure;
			},
		},
		abort: vi.fn(async () => {
			throw abortFailure;
		}),
		dispose,
	} as unknown as AgentSession;
	const engine = new SessionEngine();
	await expect(engine.dispose(session)).rejects.toMatchObject({
		message: "Session shutdown failed",
		errors: [shutdownFailure, abortFailure, disposeFailure],
	});
	expect(session.abort).toHaveBeenCalledOnce();
	expect(dispose).toHaveBeenCalledOnce();
	await expect(engine.dispose(session)).rejects.toThrow("Session shutdown failed");
	expect(dispose).toHaveBeenCalledOnce();
});

function createLayaSyncMockRuntime(events: string[], firstGate: Promise<void>): ModelRuntime {
	let refreshAttempt = 0;
	const registered = new Set<string>();
	return {
		getRegisteredProviderIds: vi.fn(() => [...registered]),
		registerNativeProvider: vi.fn((provider: { id: string; baseUrl?: string }) => {
			registered.add(provider.id);
			events.push(`register:${provider.baseUrl}`);
		}),
		unregisterProvider: vi.fn((id: string) => {
			registered.delete(id);
			events.push(`unregister:${id}`);
		}),
		refresh: vi.fn(async () => {
			refreshAttempt += 1;
			if (refreshAttempt === 1) throw new Error("transient refresh error");
			if (refreshAttempt === 2) {
				events.push("refresh2:start");
				await firstGate;
				events.push("refresh2:end");
				return {};
			}
			events.push(`refresh${refreshAttempt}`);
			return {};
		}),
	} as unknown as ModelRuntime;
}

describe("SessionEngine ModelRuntime recovery and laya-local serialization", () => {
	it("clears rejected modelPromise so subsequent getModelRuntime() retries and succeeds", async () => {
		const fakeRuntime = {
			getRegisteredProviderIds: vi.fn(() => []),
			registerNativeProvider: vi.fn(),
			unregisterProvider: vi.fn(),
			refresh: vi.fn(async () => ({})),
		} as unknown as ModelRuntime;
		const createSpy = vi
			.spyOn(ModelRuntime, "create")
			.mockRejectedValueOnce(new Error("cold boot boom"))
			.mockResolvedValueOnce(fakeRuntime);
		try {
			const engine = new SessionEngine();
			await expect(engine.getModelRuntime()).rejects.toThrow("cold boot boom");
			expect(await engine.getModelRuntime()).toBe(fakeRuntime);
			expect(createSpy).toHaveBeenCalledTimes(2);
		} finally {
			createSpy.mockRestore();
		}
	});

	it("does not latch localLayaRegisteredKey on refresh failure and serializes concurrent syncs", async () => {
		const events: string[] = [];
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const fakeRuntime = createLayaSyncMockRuntime(events, firstGate);
		const createSpy = vi.spyOn(ModelRuntime, "create").mockResolvedValueOnce(fakeRuntime);
		try {
			const engine = new SessionEngine();
			await engine.getModelRuntime();
			events.length = 0;
			const ep1 = { baseUrl: "http://127.0.0.1:1001", apiKey: "k1", modelId: "laya-1" };
			const ep2 = { baseUrl: "http://127.0.0.1:1002", apiKey: "k2", modelId: "laya-1" };

			await expect(engine.syncLocalLayaProvider(ep1)).rejects.toThrow("transient refresh error");
			const p1 = engine.syncLocalLayaProvider(ep1);
			const p2 = engine.syncLocalLayaProvider(ep2);
			await vi.waitFor(() => expect(events).toContain("refresh2:start"));
			expect(events).not.toContain("register:http://127.0.0.1:1002");
			releaseFirst();
			await Promise.all([p1, p2]);
			expect(events).toEqual([
				"register:http://127.0.0.1:1001",
				"register:http://127.0.0.1:1001",
				"refresh2:start",
				"refresh2:end",
				"register:http://127.0.0.1:1002",
				"refresh3",
			]);
		} finally {
			createSpy.mockRestore();
		}
	});
});

describe("SessionEngine laya-local failure unregister and cold-boot race", () => {
	it("unregisters half-registered laya-local after refresh failure and avoids stale cold-boot re-registration", async () => {
		const registered = new Set<string>();
		let failFirstRefresh = true;
		let releaseBoot!: () => void;
		const bootGate = new Promise<void>((resolve) => {
			releaseBoot = resolve;
		});
		const fakeRuntime = {
			getRegisteredProviderIds: vi.fn(() => [...registered]),
			registerNativeProvider: vi.fn((p: { id: string }) => registered.add(p.id)),
			unregisterProvider: vi.fn((id: string) => registered.delete(id)),
			refresh: vi.fn(async () => {
				if (failFirstRefresh) {
					failFirstRefresh = false;
					throw new Error("refresh failed after register");
				}
				return {};
			}),
		} as unknown as ModelRuntime;
		const createSpy = vi.spyOn(ModelRuntime, "create").mockImplementationOnce(async () => {
			await bootGate;
			return fakeRuntime;
		});
		try {
			const engine = new SessionEngine();
			const ep1 = { baseUrl: "http://127.0.0.1:1001", apiKey: "k1", modelId: "laya-1" };
			// Cold boot: ep1 starts boot, then null cancels before boot finishes
			const coldStart = engine.syncLocalLayaProvider(ep1);
			await engine.syncLocalLayaProvider(null);
			releaseBoot();
			await coldStart;
			expect(registered.has("laya-local")).toBe(false);

			// Register succeeds then refresh fails -> half-registered in runtime -> sync(null) must unregister
			await expect(engine.syncLocalLayaProvider(ep1)).rejects.toThrow("refresh failed after register");
			expect(registered.has("laya-local")).toBe(true);
			await engine.syncLocalLayaProvider(null);
			expect(registered.has("laya-local")).toBe(false);
		} finally {
			createSpy.mockRestore();
		}
	});
});
