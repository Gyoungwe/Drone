import { describe, expect, it, vi } from "vitest";
import {
	dimensionForLocalEmbedModel,
	HostLocalEmbedBridge,
	type HostLocalEmbeddingLike,
	type HostLocalEmbeddingRawStatus,
	sanitizeLocalEmbedError,
} from "./local-embed-host";

function makeService(modelId: string, dim: number): HostLocalEmbeddingLike {
	let disposed = false;
	return {
		embedTexts: vi.fn(async (texts: readonly string[]) => {
			if (disposed) throw new Error("service already disposed");
			return {
				vectors: texts.map(() => new Array<number>(dim).fill(0.1)),
				dimension: dim,
				model: modelId,
			};
		}),
		getLocalEmbeddingStatus: vi.fn(async () => ({
			installed: true,
			state: "ready-idle" as const,
			modelId,
			dimension: dim,
		})),
		ensureLocalEmbeddingInstalled: vi.fn(async () => ({
			installed: true,
			state: "ready-idle" as const,
			modelId,
			dimension: dim,
		})),
		clearCache: vi.fn(),
		dispose: vi.fn(async () => {
			disposed = true;
		}),
	};
}

describe("P1-1: dynamic 512d support for bge-small-zh-v1.5", () => {
	it("updates recall embedder & skill scorer dimensions to 512 after switching to bge-small-zh-v1.5", async () => {
		expect(dimensionForLocalEmbedModel("multilingual-e5-small")).toBe(384);
		expect(dimensionForLocalEmbedModel("bge-small-zh-v1.5")).toBe(512);
		expect(dimensionForLocalEmbedModel("unknown")).toBe(384);

		const e5Svc = makeService("multilingual-e5-small", 384);
		const bgeSvc = makeService("bge-small-zh-v1.5", 512);
		const bridge = new HostLocalEmbedBridge(e5Svc, (id) => (id === "bge-small-zh-v1.5" ? bgeSvc : e5Svc));

		const recall = bridge.createRecallEmbedder();
		const scorer = bridge.createSkillVectorScorer();
		expect(recall?.dimension).toBe(384);
		expect(scorer?.dimension).toBe(384);

		const installed = await bridge.install(undefined, { modelId: "bge-small-zh-v1.5" });
		expect(installed).toMatchObject({ installed: true, modelId: "bge-small-zh-v1.5", dimension: 512 });
		expect(recall?.dimension).toBe(512);
		expect(scorer?.dimension).toBe(512);

		const qVec = await scorer?.embedQuery("中文语义检索");
		expect(qVec).toBeInstanceOf(Float32Array);
		expect(qVec?.length).toBe(512);

		const sVec = await scorer?.embedSkill({ name: "s", description: "d", brief: "b", domain: "bio" });
		expect(sVec?.length).toBe(512);
	});

	it("reports 512 dimension on bge-small-zh-v1.5 install error snapshots", async () => {
		const e5Svc = makeService("multilingual-e5-small", 384);
		const failingBge: HostLocalEmbeddingLike = {
			...makeService("bge-small-zh-v1.5", 512),
			ensureLocalEmbeddingInstalled: vi.fn(async () => {
				throw new Error("checksum mismatch");
			}),
		};
		const bridge = new HostLocalEmbedBridge(e5Svc, () => failingBge);
		const errSnap = await bridge.install(undefined, { modelId: "bge-small-zh-v1.5" });
		expect(errSnap).toMatchObject({
			state: "error",
			installed: false,
			modelId: "bge-small-zh-v1.5",
			dimension: 512,
		});
	});
});

describe("P1-2: secret, URL, ANSI, and local path redaction in error snapshots", () => {
	it("redacts Bearer/hf_/sk-/ghp_ tokens, URL credentials/query, ANSI escapes, and POSIX/Windows paths", async () => {
		const toxic =
			"\u001b[31m\u001b]0;title\u0007Authorization: Bearer sk-live-secret123456 " +
			"hf_AbCdEfGhIjKlMnOpQr ghp_1234567890abcdef " +
			"https://alice:topsecret@hf.co/model?token=xyz " +
			"/Users/alice/.pi/agent/model.onnx C:\\Users\\alice\\m.onnx \\\\?\\C:\\Users\\bob\\n.onnx";
		const cleaned = sanitizeLocalEmbedError(new Error(toxic));
		for (const leak of [
			"sk-live-secret123456",
			"hf_AbCdEfGhIjKlMnOpQr",
			"ghp_1234567890abcdef",
			"topsecret",
			"token=xyz",
			"/Users/alice",
			"C:\\Users\\alice",
			"C:\\Users\\bob",
			"\u001b",
		]) {
			expect(cleaned).not.toContain(leak);
		}
		expect(cleaned.length).toBeLessThanOrEqual(200);

		const svc: HostLocalEmbeddingLike = {
			...makeService("multilingual-e5-small", 384),
			getLocalEmbeddingStatus: vi.fn(async () => {
				throw new Error(toxic);
			}),
		};
		const statusSnap = await new HostLocalEmbedBridge(svc).getStatusSnapshot();
		expect(statusSnap.embeddingUnavailableReason).not.toContain("hf_AbCdEfGhIjKlMnOpQr");
		expect(statusSnap.embeddingUnavailableReason).not.toContain("/Users/alice");
	});
});

it("P2-1: preserves working e5 service on failed bge switch (both createService throw and install throw)", async () => {
	const e5Svc = makeService("multilingual-e5-small", 384);
	let mode: "throwCreate" | "throwInstall" = "throwCreate";
	const badBge: HostLocalEmbeddingLike = {
		...makeService("bge-small-zh-v1.5", 512),
		ensureLocalEmbeddingInstalled: vi.fn(async () => {
			throw new Error("mirror down");
		}),
	};
	const bridge = new HostLocalEmbedBridge(e5Svc, () => {
		if (mode === "throwCreate") throw new Error("init boom");
		return badBge;
	});

	const err1 = await bridge.install(undefined, { modelId: "bge-small-zh-v1.5" });
	expect(err1).toMatchObject({ state: "error", modelId: "bge-small-zh-v1.5", dimension: 512 });
	expect(e5Svc.dispose).not.toHaveBeenCalled();

	mode = "throwInstall";
	const err2 = await bridge.install(undefined, { modelId: "bge-small-zh-v1.5" });
	expect(err2).toMatchObject({ state: "error", modelId: "bge-small-zh-v1.5", dimension: 512 });
	expect(badBge.dispose).toHaveBeenCalledTimes(1);
	expect(e5Svc.dispose).not.toHaveBeenCalled();

	const embedder = bridge.createRecallEmbedder();
	expect(embedder?.dimension).toBe(384);
	const vecRes = await embedder?.embedTexts(["still alive"], { role: "query" });
	expect(vecRes?.model).toBe("multilingual-e5-small");
});

it("P2-2: honors initialModelId before getStatusSnapshot and ignores slow stale status snapshots", async () => {
	let resolveSlowStatus!: (raw: HostLocalEmbeddingRawStatus) => void;
	const e5Svc: HostLocalEmbeddingLike = {
		...makeService("multilingual-e5-small", 384),
		getLocalEmbeddingStatus: vi.fn(
			() =>
				new Promise<HostLocalEmbeddingRawStatus>((r) => {
					resolveSlowStatus = r;
				}),
		),
	};
	const bgeSvc = makeService("bge-small-zh-v1.5", 512);
	const created: Array<string | undefined> = [];
	const createService = vi.fn((id?: string) => {
		created.push(id);
		return id === "bge-small-zh-v1.5" ? bgeSvc : e5Svc;
	});

	const bridgeWithInit = new HostLocalEmbedBridge(bgeSvc, createService, undefined, "bge-small-zh-v1.5");
	expect(bridgeWithInit.createRecallEmbedder()?.dimension).toBe(512);
	await bridgeWithInit.unload();
	expect(created).toEqual(["bge-small-zh-v1.5"]);

	created.length = 0;
	const bridge = new HostLocalEmbedBridge(e5Svc, createService, undefined, "multilingual-e5-small");
	const slowStatusPromise = bridge.getStatusSnapshot();
	await bridge.install(undefined, { modelId: "bge-small-zh-v1.5" });
	resolveSlowStatus({
		installed: true,
		state: "ready-idle",
		modelId: "multilingual-e5-small",
		dimension: 384,
	});
	await slowStatusPromise;
	await bridge.unload();
	expect(created).toEqual(["bge-small-zh-v1.5", "bge-small-zh-v1.5"]);
});

it("P2-3: catches sync onProgress throws and throwing getDiagnostics/getWorkerPid without rejecting", async () => {
	let failSub = true;
	const svc: HostLocalEmbeddingLike = {
		...makeService("multilingual-e5-small", 384),
		onProgress: vi.fn(() => {
			if (failSub) throw new Error("sub boom");
			return () => undefined;
		}),
		getDiagnostics: vi.fn(() => {
			throw new Error("diag boom");
		}),
		getWorkerPid: vi.fn(() => {
			throw new Error("pid boom");
		}),
	};
	const bridge = new HostLocalEmbedBridge(svc);
	const errSnap = await bridge.install(vi.fn());
	expect(errSnap).toMatchObject({ state: "error", installed: false, downloadError: "sub boom" });

	failSub = false;
	const okSnap = await bridge.install(vi.fn());
	expect(okSnap).toMatchObject({ installed: true, state: "ready-idle" });
});
