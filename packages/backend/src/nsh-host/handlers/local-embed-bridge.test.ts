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
		expect(unloadResult.status.degradedToLexical).toBe(true);
		expect(unloadResult.status.embeddingUnavailableReason).toBe("unloaded");
	});
});

describe("local-embed NSH RPC fail-closed security & edge-case normalization", () => {
	it("fails closed on malicious/invalid RPC params (modelId traversal, prototype keys, remote URL injection)", async () => {
		const emitted: DroneEvent[] = [];
		const svc = makeMockLocalEmbedService();
		const router = createNshRouter(makeTestContext(new HostLocalEmbedBridge(svc), emitted));

		const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
		const badInstallArgs: unknown[][] = [
			[{ modelId: "../../etc/passwd" }],
			[{ modelId: "https://evil.example/model.onnx" }],
			[{ modelId: "__proto__" }],
			[{ modelId: "constructor" }],
			[{ modelId: "unapproved-fp32-model" }],
			[{ downloadUrl: "https://evil.example/model.onnx" }],
			[{ baseUrl: "http://169.254.169.254/latest" }],
			[{ modelDir: "/etc" }],
			[protoPayload],
			["../evil"],
			[{ modelId: "multilingual-e5-small" }, "extra-arg"],
		];
		for (const args of badInstallArgs) {
			await expect(router.invoke("settings.localEmbedInstall", args)).rejects.toMatchObject({
				code: "INVALID_ARGS",
			});
			await expect(router.invoke("settings.localEmbedUpdate", args)).rejects.toMatchObject({
				code: "INVALID_ARGS",
			});
		}
		await expect(
			router.invoke("settings.localEmbedStatus", [{ modelId: "multilingual-e5-small" }]),
		).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
		await expect(router.invoke("settings.localEmbedUnload", [protoPayload])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
		expect(svc.ensureLocalEmbeddingInstalled).not.toHaveBeenCalled();

		// Allowlisted modelId succeeds
		const okInstall = (await router.invoke("settings.localEmbedInstall", [
			{ modelId: "multilingual-e5-small" },
		])) as LocalEmbedStatusSnapshot;
		expect(okInstall.installed).toBe(true);
	});

	it("normalizes NaN workerPid / negative dimension / non-error-state error strings for lossless JSON round-trip", async () => {
		const emitted: DroneEvent[] = [];
		const edgeService: HostLocalEmbeddingLike = {
			...makeMockLocalEmbedService(),
			getLocalEmbeddingStatus: vi.fn(async () => ({
				installed: false,
				dimension: -1,
				state: "not-installed" as const,
				error: "hf mirror unreachable",
				diskBytes: -42,
			})),
			getWorkerPid: () => Number.NaN,
		};
		const router = createNshRouter(makeTestContext(new HostLocalEmbedBridge(edgeService), emitted));
		const raw = (await router.invoke("settings.localEmbedStatus", [])) as LocalEmbedStatusSnapshot;
		const wire = JSON.parse(JSON.stringify(raw)) as LocalEmbedStatusSnapshot;
		expect(wire).toEqual(raw);
		expect(wire.dimension).toBe(384);
		expect(wire.workerPid).toBeNull();
		expect(wire.diskBytes).toBe(0);
		expect(wire.degradedToLexical).toBe(true);
		expect(wire.embeddingUnavailableReason).toBe("hf mirror unreachable");

		await expect(router.invoke("settings.localEmbedStatus", [Object.create(null)])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
		await expect(
			router.invoke("settings.localEmbedStatus", [{ [Symbol("forged")]: "bypass" }]),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
	});
});
