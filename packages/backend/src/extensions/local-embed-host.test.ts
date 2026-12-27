import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HarnessHost } from "./harness-host";
import type { EventBus } from "./host-events";
import {
	HostLocalEmbedBridge,
	type HostLocalEmbeddingLike,
	type HostLocalEmbeddingRawStatus,
	type HostSleepHygieneLike,
	LOCAL_EMBED_BRIDGE_CHANNEL,
	MEMORY_ACCESS_RECORD_CHANNEL,
	PI_KNOWLEDGE_LOCAL_EMBED_CHANNEL,
	SKILL_VECTOR_SCORER_CHANNEL,
	SleepHygieneIdleScheduler,
	sharedLocalEmbedBridgeFor,
} from "./local-embed-host";

function makeBus(): EventBus {
	const map = new Map<string, Array<(payload: unknown) => void>>();
	return {
		on(channel, handler) {
			const list = map.get(channel) ?? [];
			list.push(handler);
			map.set(channel, list);
			return () => {
				const idx = list.indexOf(handler);
				if (idx >= 0) list.splice(idx, 1);
			};
		},
		emit(channel, payload) {
			for (const fn of map.get(channel) ?? []) fn(payload);
		},
	};
}

function makeMockEmbeddingService(): HostLocalEmbeddingLike {
	return {
		embedTexts: vi.fn(async (texts) => ({
			vectors: texts.map(() => new Array<number>(384).fill(0.05)),
			dimension: 384,
			model: "multilingual-e5-small",
		})),
		getLocalEmbeddingStatus: vi.fn(async () => ({
			installed: true,
			runtimeReady: true,
			platformSupported: true,
			modelId: "multilingual-e5-small",
			dimension: 384,
			state: "ready-idle" as const,
			embedCallCount: 12,
			embedTimeoutCount: 1,
			embedTimeoutRate: 0.08,
			cacheHitCount: 9,
			inFlightDedupCount: 2,
		})),
		ensureLocalEmbeddingInstalled: vi.fn(async () => ({
			installed: true,
			state: "ready-idle" as const,
			modelId: "multilingual-e5-small",
			dimension: 384,
		})),
		getWorkerPid: vi.fn(() => 4242),
		clearCache: vi.fn(),
		dispose: vi.fn(async () => undefined),
	};
}

describe("HostLocalEmbedBridge & SleepHygieneIdleScheduler", () => {
	it("returns a process-wide singleton per fastbrain instance and bridges all 4 EventBus channels", async () => {
		const service = makeMockEmbeddingService();
		const fastbrain = { localEmbedding: service };
		const bridgeA = sharedLocalEmbedBridgeFor(fastbrain);
		const bridgeB = sharedLocalEmbedBridgeFor(fastbrain);
		expect(bridgeA).toBe(bridgeB);

		const bus = makeBus();
		const recordAccess = vi.fn();
		const detach = bridgeA.attachToEventBus(bus, { recordAccess });

		const recallReq: { v: 1; embedder?: unknown } = { v: 1 };
		bus.emit(LOCAL_EMBED_BRIDGE_CHANNEL, recallReq);
		expect(recallReq.embedder).toBeDefined();

		const skillReq: { v: 1; scorer?: unknown } = { v: 1 };
		bus.emit(SKILL_VECTOR_SCORER_CHANNEL, skillReq);
		expect(skillReq.scorer).toBeDefined();

		const knowledgeReq: { v: 1; embedder?: unknown } = { v: 1 };
		bus.emit(PI_KNOWLEDGE_LOCAL_EMBED_CHANNEL, knowledgeReq);
		expect(typeof knowledgeReq.embedder).toBe("function");

		bus.emit(MEMORY_ACCESS_RECORD_CHANNEL, { v: 1, keys: ["global:pref.md", "global:rule.md"] });
		expect(recordAccess).toHaveBeenCalledWith(["global:pref.md", "global:rule.md"]);

		const unloadRes = await bridgeA.unload();
		expect(unloadRes.unloaded).toBe(true);
		expect(service.clearCache).toHaveBeenCalledTimes(1);
		expect(service.dispose).toHaveBeenCalledTimes(1);

		detach();
	});

	it("SleepHygieneIdleScheduler skips when busy, runs L1+L2 zero-token hygiene when idle, and isolates errors", async () => {
		let idle = false;
		const runSleepHygiene = vi.fn(async () => ({ l1Folded: 1, l2Proposals: 2 }));
		const lib: HostSleepHygieneLike = {
			readSleepHygieneState: vi.fn(() => ({ lastRunAt: "2026-12-20T03:00:00Z" })),
			shouldRunSleepHygiene: vi.fn(() => ({ shouldRun: true, reason: "catchup" })),
			runSleepHygiene,
		};
		const bridge = new HostLocalEmbedBridge(makeMockEmbeddingService());
		const onReport = vi.fn();
		const onError = vi.fn();

		const scheduler = new SleepHygieneIdleScheduler({
			agentDir: "/tmp/drone-agent",
			isIdle: () => idle,
			loadSleepHygiene: async () => lib,
			embedBridge: bridge,
			onReport,
			onError,
		});

		// Busy -> skips without running
		expect(await scheduler.runIfDue()).toBe(false);
		expect(runSleepHygiene).not.toHaveBeenCalled();

		// Idle -> runs L1+L2 with enableL3GrayZone strictly false
		idle = true;
		expect(await scheduler.runIfDue()).toBe(true);
		expect(runSleepHygiene).toHaveBeenCalledTimes(1);
		const callArg = (runSleepHygiene.mock.calls[0] as unknown[])[0] as {
			enableL3GrayZone?: boolean;
			embedTexts?: unknown;
		};
		expect(callArg.enableL3GrayZone).toBe(false);
		expect(typeof callArg.embedTexts).toBe("function");
		expect(onReport).toHaveBeenCalledWith(
			{ l1Folded: 1, l2Proposals: 2 },
			expect.objectContaining({ layer: "global" }),
		);

		// Error isolation -> never throws into host process
		runSleepHygiene.mockRejectedValueOnce(new Error("sqlite busy"));
		expect(await scheduler.runIfDue()).toBe(false);
		expect(onError).toHaveBeenCalledTimes(1);
		scheduler.stop();
	});
});

describe("HostLocalEmbedBridge concurrency, SleepHygiene real contract & access isolation", () => {
	it("serializes install/update/unload races and prevents mid-install dispose", async () => {
		let finishInstall!: () => void;
		let progressCb:
			| ((
					s: Parameters<NonNullable<HostLocalEmbeddingLike["onProgress"]>>[0] extends (arg: infer T) => void
						? T
						: never,
			  ) => void)
			| undefined;
		const dispose = vi.fn(async () => {
			await new Promise((r) => setTimeout(r, 10));
		});
		const service: HostLocalEmbeddingLike = {
			...makeMockEmbeddingService(),
			ensureLocalEmbeddingInstalled: vi.fn(
				() =>
					new Promise<import("./local-embed-host").HostLocalEmbeddingRawStatus>((resolve) => {
						finishInstall = () => {
							progressCb?.({ installed: false, state: "installing", progressPct: 50 });
							resolve({
								installed: true,
								state: "ready-idle",
								modelId: "multilingual-e5-small",
								dimension: 384,
							});
						};
					}),
			),
			onProgress: (cb) => {
				progressCb = cb;
				return () => {
					progressCb = undefined;
				};
			},
			dispose,
		};
		const bridge = new HostLocalEmbedBridge(service);
		const cbA = vi.fn();
		const cbB = vi.fn();
		const pInstall = bridge.install(cbA);
		const pUpdate = bridge.update(cbB);

		// Unload during active install must refuse and not call dispose
		const midUnload = await bridge.unload();
		expect(midUnload.unloaded).toBe(false);
		expect(dispose).not.toHaveBeenCalled();

		finishInstall();
		const [resA, resB] = await Promise.all([pInstall, pUpdate]);
		expect(resA.installed).toBe(true);
		expect(resB.installed).toBe(true);
		expect(service.ensureLocalEmbeddingInstalled).toHaveBeenCalledTimes(1);
		expect(cbA).toHaveBeenCalledTimes(1);
		expect(cbB).toHaveBeenCalledTimes(1);

		// Concurrent unloads coalesce into a single dispose()
		const [u1, u2] = await Promise.all([bridge.unload(), bridge.unload()]);
		expect(u1.unloaded).toBe(true);
		expect(u2.unloaded).toBe(true);
		expect(dispose).toHaveBeenCalledTimes(1);

		// Post-dispose unload returns unloaded=false
		await bridge.dispose();
		expect((await bridge.unload()).unloaded).toBe(false);
	});
});

describe("SleepHygiene real pi-core contract & HarnessHost access isolation", () => {
	it("SleepHygieneIdleScheduler honors real pi-core { due } contract, global pi-core/memory dir, and duplicate start/stop safety", async () => {
		const readState = vi.fn(() => ({
			v: 1,
			lastRunAt: null,
			nextScheduledAt: "2026-12-25T03:00:00Z",
			lastRunDateKey: null,
		}));
		const shouldRun = vi.fn(() => ({ due: true, reason: "catch-up-overdue" }));
		const runSleepHygiene = vi.fn(async () => ({ ran: true }));
		const now = new Date("2026-12-25T10:00:00Z");
		const scheduler = new SleepHygieneIdleScheduler({
			agentDir: "/tmp/drone-agent-real",
			isIdle: () => true,
			loadSleepHygiene: async () => ({
				SLEEP_HYGIENE_STATE_FILE: ".sleep-hygiene-state.json",
				readSleepHygieneState: readState,
				shouldRunSleepHygiene: shouldRun,
				runSleepHygiene,
			}),
			now: () => now,
			onError: () => {
				throw new Error("boom inside onError");
			},
		});

		expect(await scheduler.runIfDue()).toBe(true);
		expect(readState).toHaveBeenCalledWith(
			resolve("/tmp/drone-agent-real", "pi-core", "memory", ".sleep-hygiene-state.json"),
		);
		expect(shouldRun).toHaveBeenCalledWith(expect.any(Object), now);
		expect(runSleepHygiene).toHaveBeenCalledWith(
			expect.objectContaining({
				location: { layer: "global", globalDir: resolve("/tmp/drone-agent-real", "pi-core", "memory") },
				enableL3GrayZone: false,
				now,
			}),
		);

		// Throwing onError never causes unhandled rejection
		runSleepHygiene.mockRejectedValueOnce(new Error("disk full"));
		await expect(scheduler.runIfDue()).resolves.toBe(false);

		// Duplicate start + stop clears cleanly without throwing
		scheduler.start();
		scheduler.start();
		scheduler.stop();
		expect(await scheduler.runIfDue()).toBe(false);
	});
});

describe("HarnessHost recordMemoryAccess isolation", () => {
	it("HarnessHost recordMemoryAccess isolates project candidates from global and drops other-project leaks", async () => {
		const recordAccessHits = vi.fn(() => ({ ok: true, updated: 2 }));
		const host = new HarnessHost({
			roots: () => [],
			agentDir: () => "/tmp/drone-agent-iso",
			keyProtector: () => undefined,
		});
		vi.spyOn(host.piCore, "lib").mockResolvedValue({
			recordAccessHits,
		} as unknown as Awaited<ReturnType<typeof host.piCore.lib>>);
		const deps = host.deps();
		const projA = resolve("/tmp/proj-a");
		const projB = resolve("/tmp/proj-b");
		deps.recordMemoryAccess?.(
			["shared.md", "plan.md", "foreign.md"],
			[
				{ id: "shared.md", path: "shared.md", scope: "shared", source: "vault" },
				{
					id: "plan.md",
					path: "plan.md",
					scope: "project",
					projectScoped: true,
					projectPath: projA,
					source: "vault",
				},
				{
					id: "foreign.md",
					path: "foreign.md",
					matchedScope: "other-project",
					projectPath: projB,
					source: "vault",
				},
			],
			projA,
		);
		await new Promise((r) => setTimeout(r, 10));
		expect(recordAccessHits).toHaveBeenCalledTimes(1);
		const [dbPath, hits] = recordAccessHits.mock.calls[0] as unknown as [
			string,
			Array<{ entryKey: string; namespace: string }>,
		];
		expect(dbPath).toBe(resolve("/tmp/drone-agent-iso", "pi-core", "memory", ".memory-access-stats.sqlite"));
		expect(hits.map((h) => ({ entryKey: h.entryKey, namespace: h.namespace }))).toEqual([
			{ entryKey: "global:shared.md", namespace: "global" },
			{
				entryKey: expect.stringMatching(/^project:.+:plan\.md$/),
				namespace: expect.stringMatching(/^project:/),
			},
		]);
		expect(hits.some((h) => h.entryKey.includes("foreign.md"))).toBe(false);
	});
});

it("Item #627 P0-b: converts install errors into sanitized error snapshots, broadcasts progress, and allows retry", async () => {
	let attempt = 0;
	const svc: HostLocalEmbeddingLike = {
		...makeMockEmbeddingService(),
		ensureLocalEmbeddingInstalled: vi.fn(async (): Promise<HostLocalEmbeddingRawStatus> => {
			if (++attempt === 1) throw new Error(`network\n\r\tfail ${"x".repeat(250)}`);
			return { installed: true, state: "ready-idle", modelId: "multilingual-e5-small", dimension: 384 };
		}),
	};
	const bridge = new HostLocalEmbedBridge(svc);
	const progress: Array<{ state?: string; downloadError?: string }> = [];
	const errSnap = await bridge.install((s) =>
		progress.push({ state: s.state, downloadError: s.downloadError }),
	);
	expect(errSnap).toMatchObject({
		state: "error",
		installed: false,
		degradedToLexical: true,
		modelId: "multilingual-e5-small",
	});
	expect(errSnap.downloadError?.length).toBeLessThanOrEqual(200);
	expect(errSnap.downloadError).not.toMatch(/[\r\n\t]/);
	expect(errSnap.embeddingUnavailableReason).toBe(errSnap.downloadError);
	expect(progress).toEqual([{ state: "error", downloadError: errSnap.downloadError }]);
	expect(await bridge.install()).toMatchObject({
		installed: true,
		state: "ready-idle",
		degradedToLexical: false,
	});
});

it("Item #627 P0-c: switches service via createService(modelId), persists selected model, and serializes different-model installs", async () => {
	let finishFirst!: () => void;
	let markFirstStarted!: () => void;
	const firstStarted = new Promise<void>((r) => {
		markFirstStarted = r;
	});
	const zhRaw: HostLocalEmbeddingRawStatus = {
		installed: true,
		state: "ready-idle",
		modelId: "bge-small-zh-v1.5",
		dimension: 384,
	};
	const firstSvc: HostLocalEmbeddingLike = {
		...makeMockEmbeddingService(),
		ensureLocalEmbeddingInstalled: vi.fn(
			() =>
				new Promise<HostLocalEmbeddingRawStatus>((r) => {
					finishFirst = () =>
						r({ installed: true, state: "ready-idle", modelId: "multilingual-e5-small", dimension: 384 });
					markFirstStarted();
				}),
		),
	};
	const zhSvc: HostLocalEmbeddingLike = {
		...makeMockEmbeddingService(),
		getLocalEmbeddingStatus: vi.fn(async () => zhRaw),
		ensureLocalEmbeddingInstalled: vi.fn(async () => zhRaw),
	};
	const createService = vi.fn((modelId?: string) => (modelId === "bge-small-zh-v1.5" ? zhSvc : firstSvc));
	const saveSelectedModel = vi.fn();
	const bridge = new HostLocalEmbedBridge(firstSvc, createService, saveSelectedModel);
	const pDefault = bridge.install(undefined, { modelId: "multilingual-e5-small" });
	const zhProgress = vi.fn();
	const pZh = bridge.install(zhProgress, { modelId: "bge-small-zh-v1.5" });
	await firstStarted;
	finishFirst();
	const [resDefault, resZh] = await Promise.all([pDefault, pZh]);
	expect([resDefault.modelId, resZh.modelId]).toEqual(["multilingual-e5-small", "bge-small-zh-v1.5"]);
	expect(createService).toHaveBeenCalledWith("bge-small-zh-v1.5");
	expect(firstSvc.dispose).toHaveBeenCalledTimes(1);
	expect(saveSelectedModel).toHaveBeenLastCalledWith("bge-small-zh-v1.5");
	expect(zhProgress).not.toHaveBeenCalled();
});
