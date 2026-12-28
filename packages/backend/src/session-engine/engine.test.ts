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

function createMockModelRuntime(dispose: () => Promise<void> = vi.fn(async () => undefined)): ModelRuntime {
	return {
		getRegisteredProviderIds: vi.fn(() => []),
		registerNativeProvider: vi.fn(),
		unregisterProvider: vi.fn(),
		refresh: vi.fn(async () => ({})),
		dispose,
	} as unknown as ModelRuntime;
}

describe("SessionEngine ModelRuntime recovery", () => {
	it("clears rejected modelPromise so subsequent getModelRuntime() retries and succeeds", async () => {
		const fakeRuntime = createMockModelRuntime();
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

	it("keeps shared ModelRuntime alive across single-session dispose and retires it only on host shutdown", async () => {
		const firstRuntime = createMockModelRuntime();
		const secondRuntime = createMockModelRuntime();
		const createSpy = vi
			.spyOn(ModelRuntime, "create")
			.mockResolvedValueOnce(firstRuntime)
			.mockResolvedValueOnce(secondRuntime);
		const sessionA = {
			abort: vi.fn(async () => undefined),
			dispose: vi.fn(),
		} as unknown as AgentSession;
		try {
			const engine = new SessionEngine();
			const runtimeForA = await engine.getModelRuntime();
			expect(runtimeForA).toBe(firstRuntime);

			// Disposing session A must NOT retire the shared ModelRuntime; session B keeps using it.
			await engine.dispose(sessionA);
			expect(firstRuntime.dispose).not.toHaveBeenCalled();
			expect(await engine.getModelRuntime()).toBe(firstRuntime);

			// Retiring on host shutdown disposes the shared runtime and never hands it out again.
			await engine.disposeModelRuntime();
			expect(firstRuntime.dispose).toHaveBeenCalledOnce();
			expect(await engine.getModelRuntime()).toBe(secondRuntime);
			expect(createSpy).toHaveBeenCalledTimes(2);
		} finally {
			createSpy.mockRestore();
		}
	});
});

describe("SessionEngine ModelRuntime disposal concurrency", () => {
	it("never hands out a retired runtime when disposeModelRuntime races with initialization", async () => {
		let resolveCreate!: (runtime: ModelRuntime) => void;
		const firstRuntime = createMockModelRuntime();
		const createSpy = vi.spyOn(ModelRuntime, "create").mockImplementationOnce(
			() =>
				new Promise<ModelRuntime>((resolve) => {
					resolveCreate = resolve;
				}),
		);
		try {
			const engine = new SessionEngine();
			const pendingGet = engine.getModelRuntime();
			const pendingDispose = engine.disposeModelRuntime();

			resolveCreate(firstRuntime);

			await expect(pendingGet).rejects.toThrow("ModelRuntime disposed during initialization");
			await expect(pendingDispose).resolves.toBeUndefined();
			expect(firstRuntime.dispose).toHaveBeenCalledOnce();
		} finally {
			createSpy.mockRestore();
		}
	});

	it("coalesces concurrent disposeModelRuntime calls and stays idempotent after completion", async () => {
		let finishDispose!: () => void;
		const dispose = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					finishDispose = resolve;
				}),
		);
		const runtime = createMockModelRuntime(dispose);
		const createSpy = vi.spyOn(ModelRuntime, "create").mockResolvedValueOnce(runtime);
		try {
			const engine = new SessionEngine();
			await engine.getModelRuntime();

			let secondResolved = false;
			const firstCall = engine.disposeModelRuntime();
			const secondCall = engine.disposeModelRuntime().then(() => {
				secondResolved = true;
			});

			await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
			await Promise.resolve();
			expect(secondResolved).toBe(false);

			finishDispose();
			await Promise.all([firstCall, secondCall]);
			expect(secondResolved).toBe(true);
			expect(dispose).toHaveBeenCalledOnce();

			// Subsequent dispose calls are safe no-ops.
			await engine.disposeModelRuntime();
			expect(dispose).toHaveBeenCalledOnce();
		} finally {
			createSpy.mockRestore();
		}
	});
});
