import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildMemoryVectorKey,
	hashMemoryProjectPath,
	MEMORY_VECTOR_DIM,
	MemoryVectorCache,
	type MemoryVectorEmbedFn,
} from "./memory-vector-cache.ts";

const tempDirs: string[] = [];
const openCaches: MemoryVectorCache[] = [];

afterEach(() => {
	for (const cache of openCaches.splice(0)) {
		try {
			cache.close();
		} catch {
			// already closed
		}
	}
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-mem-vec-"));
	tempDirs.push(dir);
	return dir;
}

function makeUnitVector(seed: number, dim = MEMORY_VECTOR_DIM): Float32Array {
	const vec = new Float32Array(dim);
	vec[seed % dim] = 1;
	return vec;
}

describe("MemoryVectorCache (Layer 3 memory-vectors.sqlite)", () => {
	it("creates 0o600 sqlite DB, persists 384d vectors, hits cache on unchanged content, and invalidates on archive/undo", async () => {
		const agentDir = makeAgentDir();
		const cache = new MemoryVectorCache(agentDir);
		openCaches.push(cache);

		if (process.platform !== "win32") {
			const mode = statSync(cache.dbPath).mode & 0o777;
			expect(mode).toBe(0o600);
		}

		const embedFn = vi.fn<MemoryVectorEmbedFn>(async (texts) => ({
			vectors: texts.map((_, idx) => makeUnitVector(idx + 3)),
			dimension: MEMORY_VECTOR_DIM,
			model: "multilingual-e5-small",
		}));

		const projectHash = hashMemoryProjectPath("/workspace/proj-a");
		const entry = {
			layer: "project" as const,
			projectHash,
			file: "project_hpc.md",
			text: "Run dry-lab jobs on 10.2.151.153",
		};

		const first = await cache.refreshMemoryVector(entry, embedFn);
		expect(first.status).toBe("indexed");
		expect(first.cached).toBe(false);
		expect(embedFn).toHaveBeenCalledTimes(1);

		// Second call with identical content skips embedder (PM-417 cache hit)
		const second = await cache.refreshMemoryVector(entry, embedFn);
		expect(second.status).toBe("indexed");
		expect(second.cached).toBe(true);
		expect(embedFn).toHaveBeenCalledTimes(1);

		const key = buildMemoryVectorKey("project", projectHash, "project_hpc.md");
		const row = cache.get(key);
		expect(row?.dimension).toBe(MEMORY_VECTOR_DIM);
		expect(row?.vector[3]).toBeCloseTo(1, 5);
		expect(cache.listByScope("project", projectHash)).toHaveLength(1);

		// Invalidation on archive/undo removes the cached vector
		expect(cache.invalidateByFile("project", projectHash, "project_hpc.md")).toBe(true);
		expect(cache.get(key)).toBeUndefined();
	});

	it("rejects symlinked drone directory or symlinked sqlite file", () => {
		const agentDir = makeAgentDir();
		const externalDir = makeAgentDir();
		symlinkSync(externalDir, join(agentDir, "drone"));
		expect(() => new MemoryVectorCache(agentDir)).toThrow(/symlink/i);

		const agentDir2 = makeAgentDir();
		mkdirSync(join(agentDir2, "drone"), { recursive: true });
		const realTarget = join(externalDir, "evil.sqlite");
		writeFileSync(realTarget, "");
		symlinkSync(realTarget, join(agentDir2, "drone", "memory-vectors.sqlite"));
		expect(() => new MemoryVectorCache(agentDir2)).toThrow(/symlink/i);
	});
});

describe("MemoryVectorCache PM-417 & PM-474", () => {
	it("PM-417: zero embed calls on empty batch or already-aborted signal", async () => {
		const cache = new MemoryVectorCache(makeAgentDir());
		openCaches.push(cache);
		const spyEmbed = vi.fn<MemoryVectorEmbedFn>(async () => ({
			vectors: [makeUnitVector(1)],
			dimension: MEMORY_VECTOR_DIM,
		}));
		const emptyRes = await cache.refreshMemoryVectorsBatch([], spyEmbed);
		expect(emptyRes.status).toBe("indexed");
		const ac = new AbortController();
		ac.abort();
		expect(
			await cache.refreshMemoryVector({ layer: "global", file: "a.md", text: "Arial 8pt" }, spyEmbed, {
				signal: ac.signal,
			}),
		).toMatchObject({ status: "skipped-unavailable", reason: "aborted" });
		expect(
			await cache.refreshMemoryVectorsBatch(
				[{ layer: "global", file: "a.md", text: "Arial 8pt" }],
				spyEmbed,
				{
					signal: ac.signal,
				},
			),
		).toMatchObject({ status: "skipped-unavailable", reason: "aborted" });
		expect(spyEmbed).toHaveBeenCalledTimes(0);
	});

	it("PM-474: degrades cleanly without throwing when embedder is absent, fails, times out, or returns invalid vectors", async () => {
		const cache = new MemoryVectorCache(makeAgentDir());
		openCaches.push(cache);
		expect(
			await cache.refreshMemoryVector({ layer: "global", file: "b.md", text: "Nature colors" }, undefined),
		).toMatchObject({ status: "skipped-unavailable", reason: "embedder-unavailable" });
		const failingEmbed: MemoryVectorEmbedFn = async () => {
			throw new Error("ONNX runtime crashed");
		};
		expect(
			await cache.refreshMemoryVector({ layer: "global", file: "c.md", text: "Use R 4.4" }, failingEmbed),
		).toMatchObject({ status: "skipped-unavailable", reason: "ONNX runtime crashed" });
		const badDimEmbed: MemoryVectorEmbedFn = async () => ({
			vectors: [new Float32Array(128).fill(1)],
			dimension: 128,
		});
		expect(
			await cache.refreshMemoryVector({ layer: "global", file: "d.md", text: "Bad dim" }, badDimEmbed),
		).toMatchObject({ status: "skipped-unavailable", reason: "invalid-vector" });
		const nanVec = makeUnitVector(0);
		nanVec[10] = Number.NaN;
		expect(
			await cache.refreshMemoryVector({ layer: "global", file: "e.md", text: "NaN vec" }, async () => ({
				vectors: [nanVec],
				dimension: MEMORY_VECTOR_DIM,
			})),
		).toMatchObject({ status: "skipped-unavailable", reason: "invalid-vector" });
		const slowEmbed: MemoryVectorEmbedFn = async (_texts, opts) =>
			new Promise((_resolve, reject) => {
				opts?.signal?.addEventListener("abort", () => {
					const err = new Error("aborted");
					err.name = "AbortError";
					reject(err);
				});
			});
		expect(
			await cache.refreshMemoryVector({ layer: "global", file: "f.md", text: "Slow embed" }, slowEmbed, {
				timeoutMs: 25,
			}),
		).toMatchObject({ status: "skipped-unavailable", reason: "timeout" });
	});
});

describe("MemoryVectorCache scope pruning", () => {
	it("prunes stale entries no longer present in Markdown scope", async () => {
		const agentDir = makeAgentDir();
		const cache = new MemoryVectorCache(agentDir);
		openCaches.push(cache);

		const embedFn: MemoryVectorEmbedFn = async (texts) => ({
			vectors: texts.map((_, idx) => makeUnitVector(idx + 5)),
			dimension: MEMORY_VECTOR_DIM,
		});
		const batchRes = await cache.refreshMemoryVectorsBatch(
			[
				{ layer: "global", file: "a.md", text: "Fact A" },
				{ layer: "global", file: "b.md", text: "Fact B" },
			],
			embedFn,
		);
		expect(batchRes).toMatchObject({ status: "indexed", indexedCount: 2, cachedCount: 0, skippedCount: 0 });
		expect(cache.pruneScope("global", "", new Set(["a.md"]))).toBe(1);
		expect(cache.listByScope("global", "").map((r) => r.file)).toEqual(["a.md"]);
	});

	it("PM-474: settles on hung embedder ignoring signal and handles repeated close / post-close calls safely", async () => {
		const cache = new MemoryVectorCache(makeAgentDir());
		const hungEmbed: MemoryVectorEmbedFn = () => new Promise(() => undefined);
		const res = await cache.refreshMemoryVector(
			{ layer: "global", file: "hung.md", text: "Never resolves" },
			hungEmbed,
			{ timeoutMs: 30 },
		);
		expect(res).toMatchObject({ status: "skipped-unavailable", reason: "timeout" });

		cache.close();
		expect(() => cache.close()).not.toThrow();
		expect(cache.get("global::hung.md")).toBeUndefined();
		expect(cache.listByScope("global")).toEqual([]);
		expect(cache.invalidateByFile("global", "", "hung.md")).toBe(false);
	});

	it("P1-13: hashMemoryProjectPath canonicalizes symlinks, trailing slashes, Windows casing/slashes, and NFC/NFD equivalents", () => {
		const root = makeAgentDir();
		const realProj = join(root, "real-proj");
		const linkedProj = join(root, "link-proj");
		mkdirSync(realProj, { recursive: true });
		symlinkSync(realProj, linkedProj, process.platform === "win32" ? "junction" : "dir");
		expect(hashMemoryProjectPath(realProj)).toBe(hashMemoryProjectPath(linkedProj));
		expect(hashMemoryProjectPath(realProj)).toBe(hashMemoryProjectPath(`${realProj}/`));
		expect(hashMemoryProjectPath(join(root, "cafe\u0301"))).toBe(
			hashMemoryProjectPath(join(root, "caf\u00e9")),
		);
		expect(hashMemoryProjectPath("C:/Users/Alice/Proj/")).toBe(
			hashMemoryProjectPath("c:\\users\\alice\\proj"),
		);
		expect(buildMemoryVectorKey("global", "", "feedback_cafe\u0301.md")).toBe(
			buildMemoryVectorKey("global", "", "feedback_caf\u00e9.md"),
		);
	});
});
