import { describe, expect, it, vi } from "vitest";
import { buildScopedAccessHits, HarnessHost } from "./harness-host";
import {
	HostLocalEmbedBridge,
	type HostLocalEmbeddingLike,
	type HostLocalEmbeddingRawStatus,
	toLocalEmbedStatusSnapshot,
} from "./local-embed-host";

function makeDisposableService(label: string): HostLocalEmbeddingLike {
	let disposed = false;
	return {
		embedTexts: vi.fn(async (texts: readonly string[]) => {
			if (disposed) throw new Error("LocalEmbeddingService has been disposed");
			return { vectors: texts.map(() => new Array<number>(384).fill(0.05)), dimension: 384, model: label };
		}),
		getLocalEmbeddingStatus: vi.fn(async () => ({
			installed: true,
			modelId: "multilingual-e5-small",
			dimension: 384,
			state: "ready-idle" as const,
		})),
		ensureLocalEmbeddingInstalled: vi.fn(async () => ({
			installed: true,
			modelId: "multilingual-e5-small",
			dimension: 384,
			state: "ready-idle" as const,
		})),
		clearCache: vi.fn(),
		dispose: vi.fn(async () => {
			disposed = true;
		}),
	};
}

describe("Carbon R1 CF-1: unload recovery, progressPct NaN safety, and dispose cleanup", () => {
	it("reopens a live service via createService on unload and reports degraded when no factory exists", async () => {
		let count = 0;
		const bridgeWithFactory = new HostLocalEmbedBridge(makeDisposableService("v1"), () =>
			makeDisposableService(`v${++count + 1}`),
		);
		const unloadRes = await bridgeWithFactory.unload();
		expect(unloadRes.unloaded).toBe(true);
		expect(unloadRes.status.degradedToLexical).toBe(false);
		const embedder = bridgeWithFactory.createRecallEmbedder();
		const res = await embedder?.embedTexts(["hello"], { role: "query" });
		expect(res?.model).toBe("v2");

		const noFactoryBridge = new HostLocalEmbedBridge(makeDisposableService("single"));
		const noFactoryUnload = await noFactoryBridge.unload();
		expect(noFactoryUnload.unloaded).toBe(true);
		expect(noFactoryUnload.status.degradedToLexical).toBe(true);
		expect(noFactoryUnload.status.embeddingUnavailableReason).toBe("unloaded");
	});

	it("never produces progressPct NaN -> null drift on non-finite bytes", () => {
		const snap = toLocalEmbedStatusSnapshot({
			installed: false,
			state: "installing",
			progress: { downloadedBytes: Number.NaN, totalBytes: 100 },
		});
		expect(snap.progressPct).toBeUndefined();
		const wire = JSON.stringify(snap);
		expect(JSON.parse(wire)).toEqual(snap);
	});

	it("unsubscribes pending install progress on dispose and isolates sync unsub throw", async () => {
		let emitProgress: ((raw: HostLocalEmbeddingRawStatus) => void) | undefined;
		let resolveInstall: ((raw: HostLocalEmbeddingRawStatus) => void) | undefined;
		const unsub = vi.fn(() => {
			throw new Error("unsub sync boom");
		});
		const svc: HostLocalEmbeddingLike = {
			...makeDisposableService("p"),
			onProgress: (cb) => {
				emitProgress = cb;
				return unsub;
			},
			ensureLocalEmbeddingInstalled: () =>
				new Promise<HostLocalEmbeddingRawStatus>((r) => {
					resolveInstall = r;
				}),
		};
		const bridge = new HostLocalEmbedBridge(svc);
		const listener = vi.fn();
		const installPromise = bridge.install(listener);
		await Promise.resolve();
		await bridge.dispose();
		expect(unsub).toHaveBeenCalledTimes(1);
		emitProgress?.({ installed: false, state: "installing", progressPct: 50 });
		expect(listener).not.toHaveBeenCalled();
		resolveInstall?.({ installed: true, state: "ready-idle" });
		await expect(installPromise).resolves.toMatchObject({ installed: true });
	});
});

describe("Carbon R1 CF-3 & CF-4: strict access-stats isolation and host scorer error propagation", () => {
	it("blocks all 6 adversarial cross-project and traversal access-stats payloads", async () => {
		const recordAccessHits = vi.fn(() => ({ ok: true, updated: 0 }));
		const host = new HarnessHost({
			roots: () => [],
			agentDir: () => "/tmp/agent",
			keyProtector: () => undefined,
		});
		vi.spyOn(host.piCore, "lib").mockResolvedValue({ recordAccessHits } as never);
		const deps = host.deps();
		deps.recordMemoryAccess?.(
			[
				" foreign-space.md ",
				"foreign-id",
				"../proj-b/secret.md",
				"unverified-proj.md",
				"blank-projpath.md",
				"project:other-proj:spoofed.md",
			],
			[
				{
					id: "f1",
					path: " foreign-space.md ",
					matchedScope: "other-project",
					projectPath: "/tmp/proj-b",
					source: "vault",
				},
				{
					id: "foreign-id",
					path: "notes/foreign.md",
					matchedScope: "other-project",
					projectPath: "/tmp/proj-b",
					source: "vault",
				},
				{ id: "trav", path: "../proj-b/secret.md", scope: "project", projectScoped: true, source: "vault" },
				{ id: "unv", path: "unverified-proj.md", scope: "project", projectScoped: false, source: "vault" },
				{ id: "blank", path: "blank-projpath.md", scope: "project", projectPath: "   ", source: "vault" },
				{
					id: "spoof",
					path: "project:other-proj:spoofed.md",
					projectId: "other-proj",
					scope: "project",
					source: "vault",
				},
			],
			"/tmp/proj-a",
		);
		await new Promise((r) => setTimeout(r, 20));
		expect(recordAccessHits).not.toHaveBeenCalled();
	});

	it("propagates embedTexts errors from host createSkillVectorScorer so circuit breaker can trip", async () => {
		const svc: HostLocalEmbeddingLike = {
			...makeDisposableService("err"),
			embedTexts: vi.fn(async () => {
				throw new Error("worker crashed mid-turn");
			}),
		};
		const scorer = new HostLocalEmbedBridge(svc).createSkillVectorScorer();
		await expect(
			scorer?.embedSkill({ name: "s", description: "d", brief: "b", domain: "biomed" }),
		).rejects.toThrow("worker crashed mid-turn");
	});
});

describe("Windows path & backslash normalization in buildScopedAccessHits", () => {
	it("normalizes Windows project paths and backslash relative keys while rejecting traversal, UNC, and foreign drives", () => {
		const hits = buildScopedAccessHits(
			[
				"notes\\plan.md",
				"..\\proj-b\\secret.md",
				"\\\\server\\share\\leak.md",
				"D:\\abs\\leak.md",
				"other-drive.md",
			],
			[
				{
					id: "notes\\plan.md",
					path: "notes\\plan.md",
					scope: "project",
					projectScoped: true,
					projectPath: "c:/users/dev/proj-a/",
					source: "vault",
				},
				{
					id: "..\\proj-b\\secret.md",
					path: "..\\proj-b\\secret.md",
					scope: "project",
					projectScoped: true,
					projectPath: "C:\\Users\\dev\\proj-a",
					source: "vault",
				},
				{
					id: "\\\\server\\share\\leak.md",
					path: "\\\\server\\share\\leak.md",
					scope: "project",
					projectScoped: true,
					projectPath: "C:\\Users\\dev\\proj-a",
					source: "vault",
				},
				{
					id: "D:\\abs\\leak.md",
					path: "D:\\abs\\leak.md",
					scope: "project",
					projectScoped: true,
					projectPath: "C:\\Users\\dev\\proj-a",
					source: "vault",
				},
				{
					id: "other-drive.md",
					path: "other-drive.md",
					scope: "project",
					projectScoped: true,
					projectPath: "D:\\Users\\dev\\proj-a",
					source: "vault",
				},
			],
			"C:\\Users\\dev\\proj-a",
			"2026-12-26T00:00:00Z",
			"win32",
		);
		expect(hits).toEqual([
			{
				entryKey: "project:c:/users/dev/proj-a:notes/plan.md",
				namespace: "project:c:/users/dev/proj-a",
				accessedAt: "2026-12-26T00:00:00Z",
			},
		]);
	});
});
