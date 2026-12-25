import { describe, expect, it, vi } from "vitest";
import type { EventBus } from "./host-events";
import {
	HostLocalEmbedBridge,
	type HostLocalEmbeddingLike,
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
		expect(onReport).toHaveBeenCalledWith({ l1Folded: 1, l2Proposals: 2 });

		// Error isolation -> never throws into host process
		runSleepHygiene.mockRejectedValueOnce(new Error("sqlite busy"));
		expect(await scheduler.runIfDue()).toBe(false);
		expect(onError).toHaveBeenCalledTimes(1);
		scheduler.stop();
	});
});
