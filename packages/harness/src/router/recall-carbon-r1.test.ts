import { expect, it, vi } from "vitest";
import type { IndexedEntry } from "./classify.ts";
import type { RecallCandidateItem } from "./recall-types.ts";
import {
	createSkillVectorScorerFromEmbedder,
	type RecallVectorEmbedder,
	rankCoarseCandidatesHybrid,
} from "./recall-vector.ts";
import { createSkillEmbeddingCache, prefilterSkills, SKILL_EMBEDDING_DIM } from "./skill-prefilter.ts";
import { resolveCachedSkillVector } from "./skill-prefilter-cache.ts";

function make308Skills(): IndexedEntry[] {
	return Array.from({ length: 308 }, (_, i) => ({
		kind: "skill",
		name: `bio-skill-${i}`,
		key: `skill:bio-skill-${i}`,
		domain: "biomed",
		domainSource: "rule",
		origin: "bundled",
		scope: "user",
		tools: [],
		description: `Bioinformatics skill ${i}`,
		brief: `Skill ${i}`,
		path: `/skills/${i}/SKILL.md`,
		fingerprint: `fp-${i}`,
	}));
}

it("CF-4: trips 3-error circuit breaker across 308 skills via createSkillVectorScorerFromEmbedder (4 calls, not 309)", async () => {
	const queryVec = new Array<number>(SKILL_EMBEDDING_DIM).fill(0.1);
	const embedTexts = vi.fn(async (_texts: readonly string[], opts?: { readonly role?: string }) => {
		if (opts?.role === "query") return { vectors: [queryVec], dimension: SKILL_EMBEDDING_DIM };
		throw new Error("worker crashed mid-turn");
	});
	const scorer = createSkillVectorScorerFromEmbedder({ dimension: SKILL_EMBEDDING_DIM, embedTexts });
	const cache = createSkillEmbeddingCache(512, SKILL_EMBEDDING_DIM);

	const res = await prefilterSkills(make308Skills(), {
		domains: ["biomed"],
		query: "differential expression",
		scorer,
		cache,
	});
	expect(res.mode).toBe("bm25");
	expect(embedTexts).toHaveBeenCalledTimes(4);
});

it("CF-4: propagates failed=true to all concurrent waiters sharing a rejected in-flight skill embed", async () => {
	const cache = createSkillEmbeddingCache(64, SKILL_EMBEDDING_DIM);
	const entry = make308Skills()[0] as IndexedEntry;
	const scorer = {
		dimension: SKILL_EMBEDDING_DIM,
		embedQuery: vi.fn(async () => undefined),
		embedSkill: vi.fn(
			() =>
				new Promise<Float32Array | undefined>((_resolve, reject) => {
					setTimeout(() => reject(new Error("boom")), 10);
				}),
		),
	};
	const [w1, w2] = await Promise.all([
		resolveCachedSkillVector(entry, "h1", SKILL_EMBEDDING_DIM, scorer, cache),
		resolveCachedSkillVector(entry, "h1", SKILL_EMBEDDING_DIM, scorer, cache),
	]);
	expect(w1.failed).toBe(true);
	expect(w2.failed).toBe(true);
});

it("CF-5: catches synchronous embedTexts throw cleanly, degrades to BM25, and cleans up abort listener", async () => {
	const ac = new AbortController();
	const removeSpy = vi.spyOn(ac.signal, "removeEventListener");
	const candidates: RecallCandidateItem[] = [
		{ id: "c1", summary: "TP53 mutation survival curve", source: "vault", projectScoped: true },
	];
	const syncThrowEmbedder: RecallVectorEmbedder = {
		dimension: 384,
		embedTexts: () => {
			throw new Error("sync embedTexts failure");
		},
	};
	const res = await rankCoarseCandidatesHybrid("TP53", candidates, {
		timeoutMs: 500,
		signal: ac.signal,
		embedder: syncThrowEmbedder,
	});
	expect(res.candidates[0]?.id).toBe("c1");
	expect(res.diagnostics.degradedToLexical).toBe(true);
	expect(res.diagnostics.embeddingUnavailableReason).toContain("sync embedTexts failure");
	expect(removeSpy).toHaveBeenCalled();
});
