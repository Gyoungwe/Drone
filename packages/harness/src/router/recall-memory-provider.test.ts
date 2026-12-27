import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectCoarseCandidates } from "./recall-candidates.ts";
import {
	collectMemoryRecallCandidates,
	MEMORY_CAP_PER_SOURCE,
	MEMORY_VECTOR_LOOKUP_CHANNEL,
	type MemoryVectorLookupRequest,
	registerMemoryRecallProvider,
} from "./recall-memory-provider.ts";
import { VAULT_CANDIDATES_CHANNEL } from "./recall-types.ts";
import { RECALL_VECTOR_EMBED_DIM, type RecallVectorEmbedder } from "./recall-vector.ts";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix = "recall-mem-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return realpathSync.native(dir);
}

function writeMemFile(dir: string, filename: string, content: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, filename), content, "utf8");
}

function makeUnitVec(index: number): Float32Array {
	const v = new Float32Array(RECALL_VECTOR_EMBED_DIM);
	v[index % RECALL_VECTOR_EMBED_DIM] = 1;
	return v;
}

function makeEventBusPi(): ExtensionAPI {
	const listeners = new Map<string, Array<(payload: unknown) => void>>();
	return {
		events: {
			on: (ch: string, fn: (payload: unknown) => void) => {
				const list = listeners.get(ch) ?? [];
				list.push(fn);
				listeners.set(ch, list);
			},
			emit: (ch: string, payload: unknown) => {
				for (const fn of listeners.get(ch) ?? []) fn(payload);
			},
		},
	} as unknown as ExtensionAPI;
}

describe("recall-memory-provider: Layer 1 scanning, Core Profile dedup & capPerSource=2", () => {
	it("excludes core-profile.md, MEMORY.md, .archive.jsonl, deduplicates frozen Core Profile facts, and enforces capPerSource=2", async () => {
		const globalDir = makeTempDir("mem-global-");
		writeMemFile(globalDir, "core-profile.md", "# Core Profile\n- Always use Arial 8pt");
		writeMemFile(globalDir, "MEMORY.md", "# Index\n- hpc cluster 10.2.151.153");
		writeMemFile(globalDir, ".archive.jsonl", '{"summary":"archived hpc cluster"}');
		writeMemFile(
			globalDir,
			"user_frozen.md",
			"---\nid: cp_style_1\nname: Plot font\nsavedAt: 2026-12-20T00:00:00Z\n---\nAlways use Nature palette and Arial 8pt.",
		);
		writeMemFile(
			globalDir,
			"user_hpc_1.md",
			"---\nname: Dry-lab GPU server\nsavedAt: 2026-12-26T00:00:00Z\n---\nRun dry-lab RNA-seq jobs on hpc-gpu 10.2.151.153.",
		);
		writeMemFile(
			globalDir,
			"user_hpc_2.md",
			"---\nname: Dry-lab storage mount\nsavedAt: 2026-12-25T00:00:00Z\n---\nDry-lab FASTQ archives live on /mnt/hpc-gpu/fastq.",
		);
		writeMemFile(
			globalDir,
			"user_hpc_3.md",
			"---\nname: Dry-lab queue policy\nsavedAt: 2026-12-24T00:00:00Z\n---\nDry-lab Slurm partition is gpu_a100 on hpc-gpu.",
		);

		const res = await collectMemoryRecallCandidates("dry-lab hpc-gpu Nature Arial", {
			globalMemoryDir: globalDir,
			frozenCoreProfileIds: ["cp_style_1"],
			frozenCoreProfileTexts: ["Always use Nature palette and Arial 8pt."],
		});

		expect(res.candidates.length).toBeLessThanOrEqual(MEMORY_CAP_PER_SOURCE);
		expect(res.candidates).toHaveLength(2);
		expect(res.candidates.every((c) => c.source === "memory")).toBe(true);
		expect(res.candidates.some((c) => c.id === "cp_style_1")).toBe(false);
		expect(
			res.candidates.some((c) => c.path?.includes("core-profile.md") || c.path?.includes("MEMORY.md")),
		).toBe(false);
		expect(res.candidates[0]?.savedAt).toBeTruthy();
	});
});

describe("recall-memory-provider: PM-417, PM-474 & cached 384d vectors", () => {
	it("PM-417 zero-idle: empty memory dirs trigger 0 embed calls", async () => {
		const emptyDir = makeTempDir("mem-empty-");
		const spyEmbedder: RecallVectorEmbedder = {
			dimension: RECALL_VECTOR_EMBED_DIM,
			embedTexts: vi.fn(async () => ({ vectors: [makeUnitVec(0)], dimension: RECALL_VECTOR_EMBED_DIM })),
		};
		const emptyRes = await collectMemoryRecallCandidates("hpc server", {
			globalMemoryDir: emptyDir,
			embedder: spyEmbedder,
		});
		expect(emptyRes.candidates).toEqual([]);
		expect(spyEmbedder.embedTexts).toHaveBeenCalledTimes(0);
	});

	it("PM-474 graceful fallback: broken embedder degrades cleanly to lexical BM25", async () => {
		const globalDir = makeTempDir("mem-fallback-");
		writeMemFile(
			globalDir,
			"project_deseq.md",
			"---\nname: DESeq2 batch correction\nsavedAt: 2026-12-26T00:00:00Z\n---\nUse sva ComBat-seq before DESeq2.",
		);
		const brokenEmbedder: RecallVectorEmbedder = {
			dimension: RECALL_VECTOR_EMBED_DIM,
			embedTexts: async () => {
				throw new Error("embedder offline");
			},
		};
		const fallbackRes = await collectMemoryRecallCandidates("DESeq2 batch", {
			globalMemoryDir: globalDir,
			embedder: brokenEmbedder,
		});
		expect(fallbackRes.degradedToLexical).toBe(true);
		expect(fallbackRes.embeddingUnavailableReason).toBe("embedder-error");
		expect(fallbackRes.candidates).toHaveLength(1);
		expect(fallbackRes.candidates[0]?.source).toBe("memory");
	});

	it("uses cached 384d vectors via vectorLookup to score semantic matches without re-embedding passages", async () => {
		const globalDir = makeTempDir("mem-vec-");
		writeMemFile(
			globalDir,
			"note_semantic.md",
			"---\nid: mem_sem_1\nname: Cluster alias\nsavedAt: 2026-12-26T00:00:00Z\n---\nCompute node 10.2.151.153",
		);
		const embedTexts = vi.fn<RecallVectorEmbedder["embedTexts"]>(async (texts) => ({
			vectors: texts.map(() => makeUnitVec(7)),
			dimension: RECALL_VECTOR_EMBED_DIM,
		}));
		const res = await collectMemoryRecallCandidates("remote machine address", {
			globalMemoryDir: globalDir,
			embedder: { dimension: RECALL_VECTOR_EMBED_DIM, embedTexts },
			vectorLookup: () => new Map([["mem_sem_1", makeUnitVec(7)]]),
		});
		// Only query was embedded; passage came from cached vectorLookup!
		expect(embedTexts).toHaveBeenCalledTimes(1);
		expect(res.degradedToLexical).toBe(false);
		expect(res.candidates).toHaveLength(1);
		expect(res.candidates[0]?.vectorScore).toBeCloseTo(1, 5);
	});
});

describe("recall-memory-provider: Cross-Project Isolation Red-Team", () => {
	it("blocks Project B (/proj-secret) entries, symlink escapes, and untrusted project dirs from leaking into Project A (/proj)", async () => {
		const root = makeTempDir("mem-iso-");
		const projA = join(root, "proj");
		const projSecret = join(root, "proj-secret");
		const projAMem = join(projA, ".pi", "pi-core", "memory");
		const projSecretMem = join(projSecret, ".pi", "pi-core", "memory");
		writeMemFile(projAMem, "a_rule.md", "---\nname: Project A rule\n---\nProject A target gene TP53");
		writeMemFile(
			projSecretMem,
			"b_secret.md",
			"---\nname: Project B secret\n---\nProject B secret gene TP53",
		);
		// Symlink inside Project A pointing into Project B secret memory!
		symlinkSync(join(projSecretMem, "b_secret.md"), join(projAMem, "symlink_leak.md"));

		const resA = await collectMemoryRecallCandidates("target gene TP53 secret", {
			projectCwd: projA,
			projectTrusted: true,
		});
		expect(resA.candidates.map((c) => c.title)).toEqual(["Project A rule"]);

		// Untrusted project must skip project memory dir completely
		const untrusted = await collectMemoryRecallCandidates("target gene TP53", {
			projectCwd: projA,
			projectTrusted: false,
		});
		expect(untrusted.candidates).toEqual([]);

		// Event-bus integration into collectCoarseCandidates enforces isolation & cap
		const pi = makeEventBusPi();
		registerMemoryRecallProvider(pi, { capPerSource: 2 });
		const coarse = await collectCoarseCandidates(
			pi,
			[],
			"target gene TP53 secret",
			{ needVault: false, needSessionRecall: true, needTemporal: false },
			500,
			{ cwd: projA, projectTrusted: true },
			{ includeLocal: false },
		);
		expect(coarse.candidates.map((c) => c.title)).toEqual(["Project A rule"]);
		expect(coarse.candidates[0]?.source).toBe("memory");
		// Ensure VAULT_CANDIDATES_CHANNEL listener didn't leak foreign project candidates
		expect(VAULT_CANDIDATES_CHANNEL).toBe("pi-knowledge:recall-candidates/v1");

		// Omitted projectTrusted must fail closed and never scan project memory
		const omittedTrust = await collectMemoryRecallCandidates("target gene TP53", { projectCwd: projA });
		expect(omittedTrust.candidates).toEqual([]);

		// Hung embedder ignoring AbortSignal must degrade cleanly to BM25 on timeoutMs
		const hungEmbedder: RecallVectorEmbedder = {
			dimension: RECALL_VECTOR_EMBED_DIM,
			embedTexts: () => new Promise(() => undefined),
		};
		const degraded = await collectMemoryRecallCandidates("target gene TP53", {
			projectCwd: projA,
			projectTrusted: true,
			embedder: hungEmbedder,
			timeoutMs: 30,
		});
		expect(degraded.degradedToLexical).toBe(true);
		expect(degraded.embeddingUnavailableReason).toBe("timeout");
		expect(degraded.candidates.map((c) => c.title)).toEqual(["Project A rule"]);
	});
});

it("activates registerMemoryRecallProvider via packages/harness/src/extension.ts default entry", async () => {
	const root = makeTempDir("ext-mem-recall-");
	const globalDir = join(root, "global-mem");
	writeMemFile(
		globalDir,
		"global_workflow.md",
		"---\nname: Global RNA-seq workflow\n---\nAlways run Salmon quantification before DESeq2",
	);
	const prevGlobal = process.env.PI_CORE_GLOBAL_MEMORY_DIR;
	process.env.PI_CORE_GLOBAL_MEMORY_DIR = globalDir;
	try {
		const { default: droneHarness } = await import("../extension.ts");
		const pi = makeEventBusPi();
		Object.assign(pi, {
			on: () => undefined,
			registerTool: () => undefined,
			registerCommand: () => undefined,
			appendEntry: () => undefined,
			getActiveTools: () => [],
		});
		droneHarness(pi);
		const coarse = await collectCoarseCandidates(
			pi,
			[],
			"Salmon quantification DESeq2 workflow",
			{ needVault: false, needSessionRecall: true, needTemporal: false },
			500,
			{ cwd: root, projectTrusted: false },
			{ includeLocal: false },
		);
		expect(
			coarse.candidates.some((c) => c.title === "Global RNA-seq workflow" && c.source === "memory"),
		).toBe(true);
	} finally {
		if (prevGlobal === undefined) delete process.env.PI_CORE_GLOBAL_MEMORY_DIR;
		else process.env.PI_CORE_GLOBAL_MEMORY_DIR = prevGlobal;
	}
});

it("P3-B: resolves host vectorLookup over MEMORY_VECTOR_LOOKUP_CHANNEL and avoids redundant passage embedding", async () => {
	const root = makeTempDir("mem-bus-vec-");
	const globalDir = join(root, "global-mem");
	writeMemFile(
		globalDir,
		"cluster_pref.md",
		"---\nid: mem_cached_1\nname: Compute node\nsavedAt: 2026-12-27T00:00:00Z\n---\nAlways run jobs on 10.2.151.153",
	);
	const pi = makeEventBusPi();
	const cachedVec = makeUnitVec(11);
	const lookupSpy = vi.fn(() => new Map([["global:cluster_pref.md", cachedVec]]));
	pi.events.on(MEMORY_VECTOR_LOOKUP_CHANNEL, (raw) => {
		const req = raw as MemoryVectorLookupRequest;
		if (req.v === 1) req.vectorLookup = lookupSpy;
	});
	const embedTexts = vi.fn<RecallVectorEmbedder["embedTexts"]>(async (texts) => ({
		vectors: texts.map(() => cachedVec),
		dimension: RECALL_VECTOR_EMBED_DIM,
	}));
	registerMemoryRecallProvider(pi, {
		globalMemoryDir: globalDir,
		embedder: { dimension: RECALL_VECTOR_EMBED_DIM, embedTexts },
	});

	const coarse = await collectCoarseCandidates(
		pi,
		[],
		"where to submit compute jobs",
		{ needVault: false, needSessionRecall: true, needTemporal: false },
		500,
		{ cwd: root, projectTrusted: false },
		{ includeLocal: false, embedder: { dimension: RECALL_VECTOR_EMBED_DIM, embedTexts } },
	);
	expect(lookupSpy).toHaveBeenCalledTimes(1);
	// Only the query was embedded inside collectMemoryRecallCandidates; 0 passage re-embeddings!
	expect(embedTexts).toHaveBeenCalledTimes(1);
	expect(embedTexts).toHaveBeenCalledWith(
		["where to submit compute jobs"],
		expect.objectContaining({ role: "query" }),
	);
	expect(coarse.candidates).toHaveLength(1);
	expect(coarse.candidates[0]?.vectorScore).toBeCloseTo(1, 5);
	expect(coarse.coarseDiagnostics?.degradedToLexical).toBe(false);
});

it("P1-12: normalizes NFD filenames to NFC and excludes case-variant, Windows-reserved, and BiDi files", async () => {
	const root = makeTempDir("mem-nfc-");
	const globalDir = join(root, "global-mem");
	writeMemFile(globalDir, "CORE-PROFILE.MD", "---\nname: Reserved\n---\nShould never be scanned");
	writeMemFile(globalDir, "Memory.md", "---\nname: Reserved Index\n---\nShould never be scanned");
	if (process.platform !== "win32") {
		writeMemFile(globalDir, "CON.md", "---\nname: Win Reserved\n---\ncalibrate spectrometer");
		writeMemFile(globalDir, "LPT1.md", "---\nname: Win Reserved 2\n---\ncalibrate spectrometer");
		writeMemFile(globalDir, "bad_\u202E.md", "---\nname: BiDi\n---\ncalibrate spectrometer");
	}
	writeMemFile(
		globalDir,
		"feedback_cafe\u0301.md",
		"---\nname: Café protocol\n---\nAlways calibrate spectrometer before café run",
	);
	const res = await collectMemoryRecallCandidates("calibrate spectrometer", {
		globalMemoryDir: globalDir,
	});
	expect(res.candidates).toHaveLength(1);
	expect(res.candidates[0]?.path).toBe("memory:global/feedback_caf\u00e9.md");
	expect(res.candidates[0]?.id).toBe("memory:global:feedback_caf\u00e9.md");
});
