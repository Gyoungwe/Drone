import { expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionFactory } from "../session-engine/sdk";
import {
	type HostFastbrainLike,
	HostLayaWorkerPool,
	isFastbrainMainExtensionPath,
	sharedLayaPoolFor,
	wrapFastbrainExtensionWithSharedLaya,
} from "./laya-worker-pool";

it("coalesces concurrent endpoint resolutions and keeps active worker count <= 1", async () => {
	let spawnedWorkers = 0;
	let activeWorkers = 0;
	let maxConcurrentTasks = 0;
	let runningTasks = 0;

	const pool = new HostLayaWorkerPool({
		async resolveActiveEndpoint() {
			await new Promise((r) => setTimeout(r, 15));
			if (activeWorkers === 0) {
				spawnedWorkers += 1;
				activeWorkers = 1;
			}
			return { baseUrl: "http://127.0.0.1:43210/v1", apiKey: "tok", modelId: "drone-laya-zh-en-v1" };
		},
		getWorkerPid: () => (activeWorkers > 0 ? 9999 : null),
		async dispose() {
			activeWorkers = 0;
		},
	});

	// Fire 10 concurrent Laya requests across multiple simulated sessions.
	const results = await Promise.all(
		Array.from({ length: 10 }, (_, idx) =>
			pool.runExclusive(async (ep) => {
				runningTasks += 1;
				maxConcurrentTasks = Math.max(maxConcurrentTasks, runningTasks);
				expect(ep.baseUrl).toBe("http://127.0.0.1:43210/v1");
				await new Promise((r) => setTimeout(r, 5));
				runningTasks -= 1;
				return idx;
			}),
		),
	);

	expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
	expect(spawnedWorkers).toBe(1);
	expect(activeWorkers).toBeLessThanOrEqual(1);
	expect(maxConcurrentTasks).toBe(1);

	await pool.dispose();
	expect(pool.getWorkerPid()).toBeNull();
});

it("routes multi-session pi-fastbrain decide/v1 and laya-local provider to the host singleton", async () => {
	const hostDecide = vi.fn(async (req: { question: string; input: Record<string, unknown> }) => ({
		source: "model",
		engine: "laya-local",
		question: req.question,
	}));
	const hostResolveEndpoint = vi.fn(async () => ({
		baseUrl: "http://127.0.0.1:43211/v1",
		apiKey: "shared-key",
		modelId: "drone-laya-zh-en-v1",
	}));
	const hostFastbrain: HostFastbrainLike = {
		localLaya: {
			resolveActiveEndpoint: hostResolveEndpoint,
			getWorkerPid: () => 4242,
			dispose: vi.fn(async () => undefined),
		},
		decisionModel: { decide: hostDecide },
	};

	// Two independent sessions receive the same singleton pool.
	expect(sharedLayaPoolFor(hostFastbrain)).toBe(sharedLayaPoolFor(hostFastbrain));

	const perSessionPrivateDecide = vi.fn();
	const perSessionPrivateClassify = vi.fn();
	const fakeFastbrainExt: ExtensionFactory = (pi) => {
		pi.registerProvider({
			id: "laya-local",
			classifiers: {
				"typesafe-system-one": {
					classify: perSessionPrivateClassify,
				},
			},
		} as never);
		pi.events.on("pi-fastbrain:decide/v1", (raw: unknown) => {
			perSessionPrivateDecide(raw);
		});
	};

	const wrapped = wrapFastbrainExtensionWithSharedLaya(fakeFastbrainExt, hostFastbrain);

	const registeredProviders: Array<Record<string, unknown>> = [];
	const decideHandlers: Array<(raw: unknown) => void> = [];
	const fakePi = {
		registerProvider: (cfg: Record<string, unknown>) => registeredProviders.push(cfg),
		events: {
			on: (channel: string, handler: (raw: unknown) => void) => {
				if (channel === "pi-fastbrain:decide/v1") decideHandlers.push(handler);
				return () => undefined;
			},
		},
	} as unknown as ExtensionAPI;

	// Simulate 4 sessions loading pi-fastbrain.
	for (let i = 0; i < 4; i += 1) {
		wrapped(fakePi);
	}

	// Trigger decide/v1 on all 4 sessions -> every call hits host singleton, 0 hit per-session private bridge.
	const answers: unknown[] = [];
	for (const handler of decideHandlers) {
		handler({
			question: "recall-gate.v1",
			input: { prompt: "hello" },
			answer: (p: Promise<unknown>) => answers.push(p),
		});
	}
	const resolved = await Promise.all(answers);
	expect(resolved).toHaveLength(4);
	expect(hostDecide).toHaveBeenCalledTimes(4);
	expect(perSessionPrivateDecide).not.toHaveBeenCalled();

	// The wrapped laya-local provider must replace perSessionPrivateClassify.
	expect(registeredProviders).toHaveLength(4);
	for (const cfg of registeredProviders) {
		const classifiers = cfg.classifiers as Record<string, { classify: unknown }>;
		expect(classifiers["typesafe-system-one"]?.classify).not.toBe(perSessionPrivateClassify);
	}
});

it("matches pi-fastbrain main entry paths cross-platform", () => {
	expect(isFastbrainMainExtensionPath("/app/node_modules/@gyoungwe/pi-fastbrain/dist/index.mjs")).toBe(true);
	expect(
		isFastbrainMainExtensionPath(
			"C:\\Drone\\extension-packages\\node_modules\\@gyoungwe\\pi-fastbrain\\dist\\index.mjs",
		),
	).toBe(true);
	expect(
		isFastbrainMainExtensionPath("/app/node_modules/@gyoungwe/pi-fastbrain/dist/status.readonly.mjs"),
	).toBe(false);
});
