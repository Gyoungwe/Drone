import type { Skill } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { IndexedEntry } from "./classify.ts";
import type { RouterConfig } from "./config.ts";
import { createRouterState, stableResidentSkills } from "./router.ts";
import {
	cosineSimilarity,
	createSkillEmbeddingCache,
	DEFAULT_PREFILTER_TOP_K,
	MAX_TURN_DISCLOSED_SKILLS,
	prefilterSkills,
	prefilterSkillsSync,
	SKILL_EMBEDDING_DIM,
	type SkillVectorScorer,
	skillContentHash,
} from "./skill-prefilter.ts";
import { nodePollWatcher } from "./watch.ts";

function makeBasisVector(index: number, dim = SKILL_EMBEDDING_DIM): Float32Array {
	const vec = new Float32Array(dim);
	vec[index % dim] = 1;
	return vec;
}

function makeLargeSkillCatalog(count = 308): IndexedEntry[] {
	const entries: IndexedEntry[] = [];
	for (let i = 0; i < count; i += 1) {
		const name =
			i === 137
				? "ih-involution-pathways"
				: i === 42
					? "scanpy-single-cell-qc"
					: `bio-skill-${String(i).padStart(3, "0")}`;
		const description =
			i === 137
				? "Infantile hemangioma involution pathways, endothelial apoptosis and VEGF regression analysis"
				: i === 42
					? "Single-cell RNA-seq QC, doublet removal and Scanpy clustering workflow"
					: `Specialized bioinformatics protocol number ${i} for computational genomics`;
		entries.push({
			key: `skill:${name}`,
			kind: "skill",
			name,
			description,
			brief: description.slice(0, 60),
			path: `/skills/${name}/SKILL.md`,
			domain: "single-cell-omics",
			domainSource: "declared",
			origin: "bundled",
			scope: "user",
			tools: [],
			fingerprint: `fp-${name}-v1`,
		});
	}
	return entries;
}

describe("skill-prefilter: 308+ catalog L2 disclosure cap & 384-dim cross-lingual vector hybrid", () => {
	it("caps disclosure to Top-5 (<=8) on a 308-skill domain and preserves non-disabled explicit /skill:", async () => {
		const catalog = makeLargeSkillCatalog(308);
		const res = prefilterSkillsSync(catalog, {
			domains: ["single-cell-omics"],
			query: "Scanpy single-cell RNA-seq QC doublet removal",
			explicitSkills: ["bio-skill-007", "bio-skill-008"],
		});
		expect(res.totalCandidates).toBe(308);
		expect(res.prefiltered).toBe(true);
		expect(res.mode).toBe("bm25");
		expect(res.skills.length).toBeLessThanOrEqual(MAX_TURN_DISCLOSED_SKILLS);
		expect(res.skills[0]?.name).toBe("bio-skill-007");
		expect(res.skills[1]?.name).toBe("bio-skill-008");
		expect(res.skills.map((s) => s.name)).toContain("scanpy-single-cell-qc");

		const gated = await prefilterSkills(catalog, {
			domains: ["single-cell-omics"],
			query: "Scanpy QC",
			explicitSkills: ["bio-skill-007"],
			policy: { disabledSkills: ["bio-skill-007", "scanpy-single-cell-qc"] },
		});
		expect(gated.skills.map((s) => s.name)).not.toContain("bio-skill-007");
		expect(gated.skills.map((s) => s.name)).not.toContain("scanpy-single-cell-qc");
		expect(gated.skills.length).toBe(DEFAULT_PREFILTER_TOP_K);
	});
});

describe("skill-prefilter: 384-dim cross-lingual vector hybrid & cache invalidation", () => {
	it("ranks Chinese query to English skill Top-1 and caches by skillId+contentHash", async () => {
		const catalog = makeLargeSkillCatalog(308);
		const cache = createSkillEmbeddingCache(512, SKILL_EMBEDDING_DIM);
		const targetVec = makeBasisVector(7);
		const otherVec = makeBasisVector(19);
		const embedSkill = vi.fn((skill: Pick<IndexedEntry, "name">) =>
			skill.name === "ih-involution-pathways" ? targetVec : otherVec,
		);
		const scorer: SkillVectorScorer = {
			dimension: SKILL_EMBEDDING_DIM,
			embedQuery: (q) => (q.includes("血管瘤消退") ? targetVec : otherVec),
			embedSkill,
		};

		const first = await prefilterSkills(catalog, {
			domains: ["single-cell-omics"],
			query: "血管瘤消退机制分析",
			scorer,
			cache,
		});
		expect(first.mode).toBe("hybrid");
		expect(first.prefiltered).toBe(true);
		expect(first.skills.length).toBe(DEFAULT_PREFILTER_TOP_K);
		expect(first.skills[0]?.name).toBe("ih-involution-pathways");
		expect(first.cacheMisses).toBe(308);
		expect(first.cacheHits).toBe(0);
		expect(embedSkill).toHaveBeenCalledTimes(308);

		// Second call hits cache with zero recomputation
		const second = await prefilterSkills(catalog, {
			domains: ["single-cell-omics"],
			query: "血管瘤消退机制分析",
			scorer,
			cache,
		});
		expect(second.skills[0]?.name).toBe("ih-involution-pathways");
		expect(second.cacheHits).toBe(308);
		expect(second.cacheMisses).toBe(0);
		expect(embedSkill).toHaveBeenCalledTimes(308);

		// Mutating contentHash invalidates only that skill's cache entry
		const updated = catalog.map((e) =>
			e.name === "ih-involution-pathways" ? { ...e, fingerprint: "fp-ih-v2" } : e,
		);
		const updatedTarget = updated[137];
		expect(updatedTarget && cache.has("ih-involution-pathways", skillContentHash(updatedTarget))).toBe(false);
		const third = await prefilterSkills(updated, {
			domains: ["single-cell-omics"],
			query: "血管瘤消退机制分析",
			scorer,
			cache,
		});
		expect(third.cacheHits).toBe(307);
		expect(third.cacheMisses).toBe(1);
	});
});

describe("skill-prefilter: graceful fallback", () => {
	it("gracefully degrades to pure BM25 when vector scorer fails or returns wrong dimension", async () => {
		const catalog = makeLargeSkillCatalog(50);
		const brokenScorer: SkillVectorScorer = {
			embedQuery: () => {
				throw new Error("worker offline");
			},
			embedSkill: () => makeBasisVector(0),
		};
		const res = await prefilterSkills(catalog, {
			domains: ["single-cell-omics"],
			query: "Scanpy single-cell RNA-seq",
			scorer: brokenScorer,
		});
		expect(res.mode).toBe("bm25");
		expect(res.skills[0]?.name).toBe("scanpy-single-cell-qc");
		expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0, 0]))).toBe(0);
		expect(cosineSimilarity(new Float32Array([0, 0]), new Float32Array([1, 0]))).toBe(0);
	});
});

describe("skill-prefilter: static prefix invariance and lazy MCP", () => {
	it("keeps static Level-0 system prompt prefix byte-identical after unlocking a 308-skill domain and leaves deferred MCP lazy", async () => {
		const catalog = makeLargeSkillCatalog(308);
		const deferredMcp: IndexedEntry = {
			key: "mcp:biomcp",
			kind: "mcp",
			name: "biomcp",
			description: "Biomedical MCP server",
			brief: "BioMCP",
			domain: "single-cell-omics",
			domainSource: "declared",
			origin: "mcp.json",
			scope: "user",
			exposure: "deferred",
			readiness: "configured",
			tools: [],
			fingerprint: "fp-biomcp",
		};
		const state = createRouterState();
		state.config = {
			agentDir: "/tmp/agent",
			indexDir: "/tmp/agent/drone/capability-index",
			homeDir: "/tmp/home",
			pollIntervalMs: 45_000,
			watcher: nodePollWatcher,
			overrides: {},
			models: {},
		} satisfies RouterConfig;
		state.entries = [...catalog, deferredMcp];

		const liveSkills: Skill[] = [
			{
				name: "research-workflow",
				description: "Core workflow",
				filePath: "/skills/research-workflow/SKILL.md",
				baseDir: "/skills/research-workflow",
				sourceInfo: {
					path: "/skills/research-workflow/SKILL.md",
					source: "bundled",
					scope: "user",
					origin: "package",
				},
				disableModelInvocation: false,
			},
			...catalog.map((entry) => ({
				name: entry.name,
				description: entry.description,
				filePath: entry.path ?? `/skills/${entry.name}/SKILL.md`,
				baseDir: `/skills/${entry.name}`,
				sourceInfo: {
					path: entry.path ?? "",
					source: "bundled",
					scope: "user" as const,
					origin: "package" as const,
				},
				disableModelInvocation: false,
			})),
		];

		const prefixBefore = JSON.stringify(stableResidentSkills(liveSkills, state));
		const prefiltered = await prefilterSkills(state.entries, {
			domains: ["single-cell-omics"],
			query: "Scanpy clustering",
		});
		const prefixAfter = JSON.stringify(stableResidentSkills(liveSkills, state));

		expect(prefiltered.skills.length).toBeLessThanOrEqual(MAX_TURN_DISCLOSED_SKILLS);
		// Static prefix stays byte-identical (96% Prompt Cache invariant)
		expect(prefixAfter).toBe(prefixBefore);
		// Deferred MCP stays configured/unstarted (not pre-started during prefilter)
		expect(deferredMcp.readiness).toBe("configured");
		expect(deferredMcp.tools).toEqual([]);
	});
});
