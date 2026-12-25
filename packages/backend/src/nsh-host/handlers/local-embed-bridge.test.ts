import type {
	DroneEvent,
	LocalEmbedStatusSnapshot,
	LocalEmbedUnloadResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { describe, expect, it, vi } from "vitest";
import {
	HostLocalEmbedBridge,
	type HostLocalEmbeddingLike,
	type HostLocalEmbeddingRawStatus,
} from "../../extensions/local-embed-host";
import { createNshRouter } from "../router";
import type { NshHostContext } from "../types";

const DEGRADED_STATUS: HostLocalEmbeddingRawStatus = {
	provider: "local",
	modelId: "multilingual-e5-small",
	dimension: 384,
	installed: false,
	downloading: false,
	progressPct: 37,
	state: "error",
	degradedToLexical: true,
	embeddingUnavailableReason: "sha256-mismatch",
	downloadError: "HF mirror checksum mismatch on model_quantized.onnx",
	embedCallCount: 25,
	embedTimeoutCount: 4,
	embedTimeoutRate: 0.16,
	cacheHitCount: 18,
	inFlightDedupCount: 3,
	diskBytes: 118_308_185,
};

const READY_STATUS: HostLocalEmbeddingRawStatus = {
	provider: "local",
	modelId: "multilingual-e5-small",
	dimension: 384,
	installed: true,
	state: "ready-idle",
	degradedToLexical: false,
	embedCallCount: 25,
	embedTimeoutCount: 4,
	embedTimeoutRate: 0.16,
	cacheHitCount: 18,
	inFlightDedupCount: 3,
	diskBytes: 118_308_185,
};

function makeMockLocalEmbedService(): HostLocalEmbeddingLike {
	let progressCb: ((status: HostLocalEmbeddingRawStatus) => void) | undefined;
	return {
		embedTexts: vi.fn(async () => ({ vectors: [], dimension: 384, model: "multilingual-e5-small" })),
		getLocalEmbeddingStatus: vi.fn(async () => DEGRADED_STATUS),
		ensureLocalEmbeddingInstalled: vi.fn(async () => {
			progressCb?.({
				...DEGRADED_STATUS,
				downloading: undefined,
				state: "installing",
				progressPct: undefined,
				progress: { percent: 62 },
				embeddingUnavailableReason: "downloading",
				downloadError: undefined,
			});
			return READY_STATUS;
		}),
		onProgress: (cb) => {
			progressCb = cb;
			return () => {
				progressCb = undefined;
			};
		},
		getWorkerPid: () => 9876,
		clearCache: vi.fn(),
		dispose: vi.fn(async () => undefined),
	};
}

function makeTestContext(bridge: HostLocalEmbedBridge, emitted: DroneEvent[]): NshHostContext {
	return {
		backend: { localEmbed: bridge },
		agentDir: "/tmp/drone-test-agent",
		defaultCwd: "/tmp/drone-test-cwd",
		workspaceRoots: new Set(["/tmp/drone-test-cwd"]),
		emitEvent: (ev) => {
			emitted.push(JSON.parse(JSON.stringify(ev)) as DroneEvent);
		},
	};
}

describe("PM-474 cross-process local-embed NSH RPC & event bridge JSON round-trip", () => {
	it("preserves every PM-474 & PM-417 status/error field 100% verbatim across NSH RPC JSON serialization", async () => {
		const emitted: DroneEvent[] = [];
		const router = createNshRouter(
			makeTestContext(new HostLocalEmbedBridge(makeMockLocalEmbedService()), emitted),
		);

		const rawStatus = (await router.invoke("settings.localEmbedStatus", [])) as LocalEmbedStatusSnapshot;
		const wireStatus = JSON.parse(JSON.stringify(rawStatus)) as LocalEmbedStatusSnapshot;
		expect(wireStatus).toEqual({ ...DEGRADED_STATUS, workerPid: 9876 });
	});

	it("emits local_embed_progress over event bridge and round-trips install/update/unload RPCs", async () => {
		const emitted: DroneEvent[] = [];
		const router = createNshRouter(
			makeTestContext(new HostLocalEmbedBridge(makeMockLocalEmbedService()), emitted),
		);

		const installResult = JSON.parse(
			JSON.stringify(await router.invoke("settings.localEmbedInstall", [])),
		) as LocalEmbedStatusSnapshot;
		expect(installResult.installed).toBe(true);
		expect(installResult.degradedToLexical).toBe(false);
		expect(emitted).toHaveLength(1);
		expect(emitted[0]).toMatchObject({
			type: "local_embed_progress",
			status: {
				downloading: true,
				progressPct: 62,
				degradedToLexical: true,
				embeddingUnavailableReason: "downloading",
				embedTimeoutCount: 4,
			},
		});

		const updateResult = JSON.parse(
			JSON.stringify(await router.invoke("settings.localEmbedUpdate", [])),
		) as LocalEmbedStatusSnapshot;
		expect(updateResult.installed).toBe(true);

		const unloadResult = JSON.parse(
			JSON.stringify(await router.invoke("settings.localEmbedUnload", [])),
		) as LocalEmbedUnloadResult;
		expect(unloadResult.unloaded).toBe(true);
		expect(unloadResult.status.provider).toBe("local");
	});
});
