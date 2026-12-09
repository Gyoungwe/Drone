/** Resource briefs moved from the host (D3): store, service, and how briefs reach the index. */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	acceptBrief,
	BRIEF_SYSTEM_PROMPT,
	type BriefInput,
	briefFingerprint,
} from "../src/briefs/brief-text.ts";
import { BRIEF_BATCH, createBriefService, type SummaryCompletion } from "../src/briefs/service.ts";
import { BriefStoreCorruptedError, briefsFile, createBriefStore } from "../src/briefs/store.ts";
import { createModelLayer, modelHints, startBriefFill } from "../src/models/layer.ts";
import { classifyEntry } from "../src/router/classify.ts";
import { BODY_MARKER, SECRET, skillWithBody, tempDir } from "./helpers.ts";

const scanpy: BriefInput = {
	kind: "skill",
	id: "scanpy",
	name: "scanpy",
	description: "Analyze single-cell RNA-seq data with Scanpy: QC, clustering, marker genes.",
};

async function service(complete: SummaryCompletion) {
	const path = briefsFile(await tempDir());
	return { path, briefs: createBriefService({ store: createBriefStore(path), complete, now: () => 1000 }) };
}

describe("resource briefs", () => {
	it("round-trips a model brief through drone/resource-briefs.json", async () => {
		const complete = vi.fn<SummaryCompletion>(async () => "用 Scanpy 做单细胞数据的质控和聚类");
		const { path, briefs } = await service(complete);
		const result = await briefs.generate([scanpy]);
		const brief = { zh: "用 Scanpy 做单细胞数据的质控和聚类", source: "model", fresh: true, updatedAt: 1000 };
		expect(result).toEqual({ status: "ok", results: [{ key: "skill:scanpy", brief }] });
		expect(path).toMatch(/drone[\\/]resource-briefs\.json$/);
		expect(JSON.parse(await readFile(path, "utf8")).briefs["skill:scanpy"]).toEqual({
			zh: brief.zh,
			source: "model",
			fingerprint: briefFingerprint(scanpy),
			updatedAt: 1000,
		});
		const reread = createBriefService({ store: createBriefStore(path), complete });
		expect(reread.get([scanpy])).toEqual({ "skill:scanpy": brief });
		expect(complete).toHaveBeenCalledExactlyOnceWith(
			BRIEF_SYSTEM_PROMPT,
			expect.stringContaining("名称：scanpy"),
			200,
		);
	});

	it("keeps the host fingerprint format, so the old brief file carries over", () => {
		expect(briefFingerprint(scanpy)).toMatch(/^[0-9a-f]{16}$/);
		expect(briefFingerprint({ ...scanpy, kind: "mcp", description: "npx x" })).toBe(
			briefFingerprint({ ...scanpy, kind: "mcp", description: "other" }),
		);
	});

	it("marks a stale brief, regenerates it, and never overwrites a user brief", async () => {
		const complete = vi
			.fn<SummaryCompletion>()
			.mockResolvedValueOnce("单细胞测序数据分析")
			.mockResolvedValue("单细胞与空间转录组分析");
		const { briefs } = await service(complete);
		await briefs.generate([scanpy]);
		const changed = { ...scanpy, description: "Spatial too." };
		expect(briefs.get([changed])["skill:scanpy"]?.fresh).toBe(false);
		const again = await briefs.generate([changed]);
		expect(again.status === "ok" && again.results[0]?.brief?.zh).toBe("单细胞与空间转录组分析");
		await briefs.set("skill:scanpy", " 我写的简介 ");
		const kept = await briefs.fill([{ ...scanpy, description: "x" }]);
		expect(kept.status === "ok" && kept.results[0]?.brief).toMatchObject({
			zh: "我写的简介",
			source: "user",
		});
		expect(complete).toHaveBeenCalledTimes(2);
		await expect(briefs.set("skill:scanpy", "长".repeat(61))).rejects.toThrow(/invalid/);
		expect(briefs.get([scanpy])["skill:scanpy"]?.zh).toBe("我写的简介");
	});

	it("keeps a user brief written while the model was still answering", async () => {
		const path = briefsFile(await tempDir());
		const store = createBriefStore(path);
		const briefs = createBriefService({
			store,
			complete: async () => {
				await store.change("skill:scanpy", () => ({
					zh: "用户抢先写的",
					source: "user",
					fingerprint: "",
					updatedAt: 1,
				}));
				return "模型写的简介";
			},
		});
		const result = await briefs.generate([scanpy]);
		expect(result.status === "ok" && result.results[0]?.brief?.zh).toBe("用户抢先写的");
	});
});

describe("resource briefs: availability, corruption and the index", () => {
	it("is unavailable without a summary model and writes nothing; caps a generate batch", async () => {
		const { path, briefs } = await service(async () => null);
		expect(await briefs.generate([scanpy])).toEqual({ status: "unavailable" });
		expect(existsSync(path)).toBe(false);
		const outputs = ["第一行\n第二行", "English only", "单细胞数据分析"];
		const many = await service(async () => {
			const next = outputs.shift();
			if (next === undefined) throw new Error("provider offline");
			return next;
		});
		const items = Array.from({ length: BRIEF_BATCH + 2 }, (_, i) => ({ ...scanpy, id: `s${i}` }));
		const result = await many.briefs.generate(items);
		if (result.status !== "ok") throw new Error("expected ok");
		expect(result.results).toHaveLength(BRIEF_BATCH);
		expect(result.results.map((r) => r.error ?? r.brief?.zh)).toEqual([
			"第一行",
			"brief-rejected",
			"单细胞数据分析",
			"provider offline",
			"provider offline",
			"provider offline",
		]);
	});

	it("surfaces a corrupt file instead of overwriting it", async () => {
		const { path, briefs } = await service(async () => "单细胞");
		await mkdir(join(path, ".."), { recursive: true });
		await writeFile(path, "{ not json");
		expect(() => briefs.get([scanpy])).toThrow(BriefStoreCorruptedError);
		await expect(briefs.set("skill:scanpy", "单细胞")).rejects.toBeInstanceOf(BriefStoreCorruptedError);
		expect(await readFile(path, "utf8")).toBe("{ not json");
	});

	it("gently cleans quotes, prefixes, multi-line chatter, and over-length output while rejecting non-Chinese", () => {
		expect(acceptBrief("「检索 PubMed 文献并整理引用」")).toBe("检索 PubMed 文献并整理引用");
		expect(acceptBrief("长".repeat(41))).toBe("长".repeat(40));
		expect(acceptBrief("# 标题")).toBe("标题");
		expect(acceptBrief("- 用于单细胞分析\n附加解释")).toBe("用于单细胞分析");
		expect(acceptBrief("English only summary")).toBeNull();
		expect(acceptBrief("仅")).toBeNull();
	});

	it("feeds the index: a stored brief wins over the first sentence; a fill marks the index dirty", async () => {
		const dir = await tempDir();
		const entry = await skillWithBody(dir);
		const layer = createModelLayer(dir);
		const registry = {
			find: vi.fn(() => ({ id: "summary" })),
			complete: vi.fn(async () => ({
				stopReason: "stop",
				content: [{ type: "text", text: "画论文图表的技能" }],
			})),
		} as unknown as ModelRegistry;
		layer.current = { registry, settings: { summary: { provider: "p", model: "summary" }, threshold: 0.6 } };
		const before = await modelHints(layer, [entry], {}, dir);
		expect(classifyEntry(entry, {}, before.get(entry.key)).brief).toBe("Make figures.");
		const dirty = vi.fn();
		startBriefFill(layer, [entry], before, dirty);
		await layer.briefJob;
		expect(dirty).toHaveBeenCalledOnce();
		const after = await modelHints(layer, [entry], {}, dir);
		expect(classifyEntry(entry, {}, after.get(entry.key)).brief).toBe("画论文图表的技能");
		const prompt = JSON.stringify(vi.mocked(registry.complete).mock.calls);
		expect(prompt).not.toContain(BODY_MARKER);
		expect(prompt).not.toContain(SECRET);
	});
});
