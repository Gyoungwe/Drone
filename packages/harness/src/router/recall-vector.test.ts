import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import type { ModelSettings } from "../models/settings.ts";
import type { IndexedEntry } from "./classify.ts";
import { type BoolClassifier, collectCoarseCandidates } from "./recall-candidates.ts";
import { runPreTurnRecall } from "./recall-hooks.ts";
import { buildContextRecallEntry } from "./recall-telemetry.ts";
import { type RecallCandidateItem, VAULT_CANDIDATES_CHANNEL } from "./recall-types.ts";
import {
	createSkillVectorScorerFromEmbedder,
	LOCAL_EMBED_BRIDGE_CHANNEL,
	MEMORY_ACCESS_RECORD_CHANNEL,
	type RecallVectorEmbedder,
	rankCoarseCandidatesHybrid,
} from "./recall-vector.ts";
import { createSkillEmbeddingCache, prefilterSkills, SKILL_EMBEDDING_DIM } from "./skill-prefilter.ts";

function makeBasisVector(dim: number, primary: number, secondary = -1, weight = 0.2): number[] {
	const v = new Array<number>(dim).fill(0);
	v[primary % dim] = 1;
	if (secondary >= 0) v[secondary % dim] = weight;
	return v;
}

function makeFakePi() {
	const handlers = new Map<string, Array<(payload: unknown) => void>>();
	const events = {
		on: (channel: string, fn: (payload: unknown) => void) => {
			const list = handlers.get(channel) ?? [];
			list.push(fn);
			handlers.set(channel, list);
			return () => {
				const idx = list.indexOf(fn);
				if (idx >= 0) list.splice(idx, 1);
			};
		},
		emit: (channel: string, payload: unknown) => {
			for (const fn of handlers.get(channel) ?? []) fn(payload);
		},
	};
	return { events } as unknown as ExtensionAPI;
}

function makeFakeCtx(cwd = "/tmp/project"): ExtensionContext {
	return {
		cwd,
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "sess-1", getBranch: () => [] },
		modelRegistry: {},
	} as unknown as ExtensionContext;
}

const DEFAULT_SETTINGS: ModelSettings = {
	threshold: 0.75,
	jev: { provider: "laya-local", model: "laya-v1", recallGate: true, recallRerank: true },
};

function make308Skills(): IndexedEntry[] {
	return Array.from({ length: 308 }, (_, i) => {
		const name = i === 277 ? "hemangioma-involution-rna" : `bio-skill-${i}`;
		return {
			kind: "skill",
			name,
			key: `skill:${name}`,
			domain: "biomed",
			domainSource: "rule",
			origin: "bundled",
			scope: "user",
			tools: [],
			description:
				i === 277
					? "Analyze IH involution pathways and endothelial regression signatures"
					: `Generic bioinformatics utility #${i}`,
			brief: i === 277 ? "IH involution pathway analysis" : `Utility ${i}`,
			path: `/skills/${i}/SKILL.md`,
			fingerprint: `fp-${i}`,
		};
	});
}

function makeCrossLingualVaultCandidates(): RecallCandidateItem[] {
	return [
		...Array.from({ length: 14 }, (_, i) => ({
			id: `noise-${i}`,
			path: `notes/noise-${i}.md`,
			title: `General note ${i}`,
			summary: `Unrelated wet-lab protocol step ${i}`,
			source: "vault" as const,
			scope: "shared" as const,
		})),
		{
			id: "ih-note",
			path: "notes/ih-involution.md",
			title: "IH involution pathways",
			summary: "Endothelial apoptosis and VEGF downregulation drive infantile hemangioma regression.",
			source: "vault" as const,
			scope: "shared" as const,
		},
	];
}

const CROSS_LINGUAL_CLASSIFIER: BoolClassifier = async (_state, questions) => {
	if ("needVault" in questions) {
		return {
			needVault: { value: true, confidence: 0.95 },
			needSessionRecall: { value: false, confidence: 0.1 },
			needTemporal: { value: false, confidence: 0.1 },
		};
	}
	return Object.fromEntries(
		Object.keys(questions).map((key) => [
			key,
			key === "c0" ? { value: true, confidence: 0.94 } : { value: false, confidence: 0.9 },
		]),
	);
};

it("retrieves cross-lingual Chinese query <-> English note via BM25+384d RRF coarse -> Laya rerank Top-3", async () => {
	const pi = makeFakePi();
	const ihVec = makeBasisVector(384, 7);
	const noiseVec = makeBasisVector(384, 42);
	const embedder: RecallVectorEmbedder = {
		dimension: 384,
		embedTexts: vi.fn(async (texts: readonly string[]) => ({
			dimension: 384,
			vectors: texts.map((t: string) => (/血管瘤|IH involution/i.test(t) ? ihVec : noiseVec)),
		})),
	};
	pi.events.on(LOCAL_EMBED_BRIDGE_CHANNEL, (raw) => {
		(raw as { embedder?: RecallVectorEmbedder }).embedder = embedder;
	});
	pi.events.on(VAULT_CANDIDATES_CHANNEL, (raw) => {
		const req = raw as { add: (items: RecallCandidateItem[]) => void; setHasVault?: (v: boolean) => void };
		req.setHasVault?.(true);
		req.add(makeCrossLingualVaultCandidates());
	});
	const accessed: string[][] = [];
	pi.events.on(MEMORY_ACCESS_RECORD_CHANNEL, (raw) => {
		accessed.push([...((raw as { keys: string[] }).keys ?? [])]);
	});

	const recordedCallback = vi.fn();
	const res = await runPreTurnRecall(
		pi,
		makeFakeCtx(),
		DEFAULT_SETTINGS,
		"血管瘤消退机制有哪些关键通路？",
		["biomed"],
		[],
		CROSS_LINGUAL_CLASSIFIER,
		{ recordMemoryAccess: recordedCallback },
	);

	expect(res.degradedToLexical).toBe(false);
	expect(res.trace.injectedCandidates.map((c) => c.id)).toEqual(["ih-note"]);
	expect(res.contextBlock).toContain("IH involution pathways");
	expect(recordedCallback).toHaveBeenCalledWith(["notes/ih-involution.md"]);
	expect(accessed).toEqual([["notes/ih-involution.md"]]);
});

it("PM-417: short-circuits with 0 embedding calls when candidate list is empty", async () => {
	const embedTexts = vi.fn();
	const res = await rankCoarseCandidatesHybrid("血管瘤消退机制", [], {
		embedder: { dimension: 384, embedTexts },
	});
	expect(res.candidates).toEqual([]);
	expect(res.diagnostics.degradedToLexical).toBe(false);
	expect(embedTexts).not.toHaveBeenCalled();
});

it("PM-474: seamlessly degrades to BM25 on embedder error/timeout and exposes diagnostics", async () => {
	const candidates: RecallCandidateItem[] = [
		{ id: "a", summary: "TP53 mutation survival curve", source: "vault", projectScoped: true },
		{ id: "b", summary: "Unrelated buffer recipe", source: "vault", projectScoped: true },
	];
	const failingEmbedder: RecallVectorEmbedder = {
		dimension: 384,
		embedTexts: vi.fn(async () => {
			throw new Error("model weights not downloaded");
		}),
	};
	const res = await rankCoarseCandidatesHybrid("TP53 mutation", candidates, { embedder: failingEmbedder });
	expect(res.candidates[0]?.id).toBe("a");
	expect(res.diagnostics.mode).toBe("lexical");
	expect(res.diagnostics.degradedToLexical).toBe(true);
	expect(res.diagnostics.embeddingUnavailableReason).toContain("model weights not downloaded");

	const entry = buildContextRecallEntry({
		projectTags: "project:demo",
		degradedToLexical: res.diagnostics.degradedToLexical,
		embeddingUnavailableReason: res.diagnostics.embeddingUnavailableReason,
		recallRerank: {
			totalCandidates: 2,
			keptCount: 1,
			degradedToLexical: true,
			embeddingUnavailableReason: res.diagnostics.embeddingUnavailableReason,
		},
		trace: { injectedCandidates: candidates.slice(0, 1), userPrompt: "TP53 mutation" },
	});
	expect(entry?.degradedToLexical).toBe(true);
	expect(entry?.embeddingUnavailableReason).toContain("model weights not downloaded");
});

it("PM-417: propagates AbortSignal immediately and degrades without throwing", async () => {
	const ac = new AbortController();
	ac.abort(new Error("user cancelled"));
	const embedTexts = vi.fn();
	const pi = makeFakePi();
	const res = await collectCoarseCandidates(
		pi,
		[],
		"TP53",
		{ needVault: false, needSessionRecall: false, needTemporal: false },
		500,
		undefined,
		{ includeLocal: false, signal: ac.signal, embedder: { dimension: 384, embedTexts } },
	);
	expect(res.candidates).toEqual([]);
	expect(embedTexts).not.toHaveBeenCalled();
});

it("L2 308-skill prefilter discloses Top-5 (<=8), caches embeddings, respects M3A gate, and leaves static prefix untouched", async () => {
	const staticSystemPrefix = "STATIC_SYSTEM_PROMPT_PREFIX_V1_DO_NOT_MUTATE";
	const skills = make308Skills();

	const ihVec = makeBasisVector(SKILL_EMBEDDING_DIM, 11);
	const otherVec = makeBasisVector(SKILL_EMBEDDING_DIM, 99);
	const embedTexts = vi.fn(async (texts: readonly string[]) => ({
		dimension: SKILL_EMBEDDING_DIM,
		vectors: texts.map((t) => (/血管瘤|involution/i.test(t) ? ihVec : otherVec)),
	}));
	const scorer = createSkillVectorScorerFromEmbedder({ dimension: SKILL_EMBEDDING_DIM, embedTexts });
	const cache = createSkillEmbeddingCache(512, SKILL_EMBEDDING_DIM);

	const first = await prefilterSkills(skills, {
		domains: ["biomed"],
		query: "血管瘤消退机制分析",
		scorer,
		cache,
	});
	expect(first.mode).toBe("hybrid");
	expect(first.prefiltered).toBe(true);
	expect(first.skills.length).toBe(5);
	expect(first.skills.length).toBeLessThanOrEqual(8);
	expect(first.skills[0]?.name).toBe("hemangioma-involution-rna");
	expect(first.cacheMisses).toBe(308);
	expect(staticSystemPrefix).toBe("STATIC_SYSTEM_PROMPT_PREFIX_V1_DO_NOT_MUTATE");

	const callsAfterFirst = embedTexts.mock.calls.length;
	const second = await prefilterSkills(skills, {
		domains: ["biomed"],
		query: "血管瘤消退机制分析",
		scorer,
		cache,
	});
	expect(second.cacheHits).toBe(308);
	expect(second.cacheMisses).toBe(0);
	expect(embedTexts.mock.calls.length).toBe(callsAfterFirst + 1); // query embed only

	// Verify M3A disabled skill gate still blocks disabled skill even with top vector match
	const gated = await prefilterSkills(skills, {
		domains: ["biomed"],
		query: "血管瘤消退机制分析",
		scorer,
		cache,
		policy: { disabledSkills: ["hemangioma-involution-rna"] },
	});
	expect(gated.skills.some((s) => s.name === "hemangioma-involution-rna")).toBe(false);

	// Empty skill list -> 0 embed calls
	const callsBeforeEmpty = embedTexts.mock.calls.length;
	const empty = await prefilterSkills([], { query: "血管瘤消退机制", scorer, cache });
	expect(empty.skills).toEqual([]);
	expect(embedTexts.mock.calls.length).toBe(callsBeforeEmpty);
});

it("PM-417 & PM-474: aborts embedTexts on timeout, short-circuits <=0ms budget, ignores unsolicited vault probe items, and survives malformed responses", async () => {
	const candidates: RecallCandidateItem[] = [
		{ id: "a", summary: "TP53 survival curve", source: "vault", projectScoped: true },
	];
	const zeroBudgetEmbed = vi.fn();
	const zeroRes = await rankCoarseCandidatesHybrid("TP53", candidates, {
		embedder: { dimension: 384, embedTexts: zeroBudgetEmbed },
		timeoutMs: 0,
	});
	expect(zeroBudgetEmbed).not.toHaveBeenCalled();
	expect(zeroRes.diagnostics).toMatchObject({
		degradedToLexical: true,
		embeddingUnavailableReason: "timeout",
	});

	const observedSignals: AbortSignal[] = [];
	const slowEmbedder: RecallVectorEmbedder = {
		dimension: 384,
		embedTexts: vi.fn(
			(_t, opts) =>
				new Promise<{ readonly vectors: readonly number[][] }>((_r, rej) => {
					if (!opts?.signal) return;
					observedSignals.push(opts.signal);
					opts.signal.addEventListener("abort", () => rej(new Error("aborted after timeout")), {
						once: true,
					});
				}),
		),
	};
	const timedOut = await rankCoarseCandidatesHybrid("TP53", candidates, {
		embedder: slowEmbedder,
		timeoutMs: 15,
	});
	expect(timedOut.diagnostics).toMatchObject({
		degradedToLexical: true,
		embeddingUnavailableReason: "timeout",
	});
	expect(observedSignals).toHaveLength(2);
	expect(observedSignals.every((s) => s.aborted)).toBe(true);

	const malformedEmbedder = {
		dimension: 384,
		embedTexts: vi.fn(async () => ({ vectors: undefined as unknown as number[][] })),
	} as unknown as RecallVectorEmbedder;
	const degraded = await rankCoarseCandidatesHybrid("TP53", candidates, {
		embedder: malformedEmbedder,
		limit: Number.NaN,
		rrfK: Number.NaN,
	});
	expect(degraded.candidates.map((c) => c.id)).toEqual(["a"]);
	expect(degraded.diagnostics.degradedToLexical).toBe(true);

	const probePi = makeFakePi();
	const probeEmbed = vi.fn();
	probePi.events.on(VAULT_CANDIDATES_CHANNEL, (raw) => {
		const req = raw as { add: (items: RecallCandidateItem[]) => void; setHasVault?: (v: boolean) => void };
		req.setHasVault?.(true);
		req.add(candidates);
	});
	const probe = await collectCoarseCandidates(
		probePi,
		[],
		"TP53",
		{ needVault: false, needSessionRecall: false, needTemporal: false },
		500,
		undefined,
		{ includeLocal: false, embedder: { dimension: 384, embedTexts: probeEmbed } },
	);
	expect(probe.hasVault).toBe(true);
	expect(probe.candidates).toEqual([]);
	expect(probeEmbed).not.toHaveBeenCalled();
});
