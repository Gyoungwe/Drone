import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RESOURCE_BRIEF_BATCH, type ResourceBriefInput } from "@drone/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { JsonStoreCorruptedError } from "../json-store";
import type { SummaryCompletion } from "../session-engine/summary-model";
import { acceptBrief, BRIEF_SYSTEM_PROMPT, briefFingerprint } from "./brief-text";
import { createResourceBriefService } from "./service";
import { createResourceBriefStore, RESOURCE_BRIEFS_FILE } from "./store";

const scanpy: ResourceBriefInput = {
	kind: "skill",
	id: "scanpy",
	name: "scanpy",
	description: "Analyze single-cell RNA-seq data with Scanpy: QC, clustering, marker genes.",
};

/** 每个用例的简介库文件（beforeEach 重建） */
const files = { path: "" };

beforeEach(async () => {
	files.path = join(await mkdtemp(join(tmpdir(), "drone-briefs-")), RESOURCE_BRIEFS_FILE);
});

function service(complete: SummaryCompletion, now = () => 1000) {
	return createResourceBriefService({ store: createResourceBriefStore(files.path), complete, now });
}

describe("resource brief store", () => {
	it("round-trips a model brief through the JSON file", async () => {
		const complete = vi.fn<SummaryCompletion>(
			async () => "用 Scanpy 做单细胞测序数据的质控、聚类和标记基因分析",
		);
		const briefs = service(complete);
		const result = await briefs.generate([scanpy]);
		expect(result).toEqual({
			status: "ok",
			results: [
				{
					key: "skill:scanpy",
					brief: {
						zh: "用 Scanpy 做单细胞测序数据的质控、聚类和标记基因分析",
						source: "model",
						fresh: true,
						updatedAt: 1000,
					},
				},
			],
		});
		const file = JSON.parse(await readFile(files.path, "utf8"));
		expect(file.briefs["skill:scanpy"]).toEqual({
			zh: "用 Scanpy 做单细胞测序数据的质控、聚类和标记基因分析",
			source: "model",
			fingerprint: briefFingerprint(scanpy),
			updatedAt: 1000,
		});
		expect(await service(complete).get([scanpy])).toEqual({
			"skill:scanpy": result.status === "ok" && result.results[0]?.brief,
		});
		expect(complete).toHaveBeenCalledExactlyOnceWith(
			BRIEF_SYSTEM_PROMPT,
			expect.stringContaining("名称：scanpy"),
			200,
		);
	});

	it("surfaces a corrupt or malformed file instead of overwriting it", async () => {
		await writeFile(files.path, "{ not json", "utf8");
		const complete = vi.fn<SummaryCompletion>(async () => "单细胞数据分析");
		await expect(service(complete).get([scanpy])).rejects.toBeInstanceOf(JsonStoreCorruptedError);
		await expect(service(complete).generate([scanpy])).rejects.toBeInstanceOf(JsonStoreCorruptedError);
		await expect(service(complete).set("skill:scanpy", "单细胞")).rejects.toBeInstanceOf(
			JsonStoreCorruptedError,
		);
		expect(await readFile(files.path, "utf8")).toBe("{ not json");
		await writeFile(files.path, JSON.stringify({ v: 1, briefs: { "skill:x": { zh: 3 } } }), "utf8");
		await expect(service(complete).get([scanpy])).rejects.toBeInstanceOf(JsonStoreCorruptedError);
		expect(complete).not.toHaveBeenCalled();
	});
});

describe("resource brief generation", () => {
	it("marks a model brief stale when the source description changes and regenerates it", async () => {
		const complete = vi
			.fn<SummaryCompletion>()
			.mockResolvedValueOnce("单细胞测序数据分析")
			.mockResolvedValueOnce("单细胞与空间转录组数据分析");
		const briefs = service(complete);
		await briefs.generate([scanpy]);
		const changed = { ...scanpy, description: `${scanpy.description} Spatial too.` };
		expect((await briefs.get([changed]))["skill:scanpy"]?.fresh).toBe(false);
		expect((await briefs.get([scanpy]))["skill:scanpy"]?.fresh).toBe(true);
		await briefs.generate([scanpy]);
		expect(complete).toHaveBeenCalledTimes(1);
		const again = await briefs.generate([changed]);
		expect(again.status === "ok" && again.results[0]?.brief?.zh).toBe("单细胞与空间转录组数据分析");
	});

	it("never overwrites a user brief with a model one until the user clears it", async () => {
		const complete = vi.fn<SummaryCompletion>(async () => "模型写的简介");
		const briefs = service(complete);
		expect(await briefs.set("skill:scanpy", "  我自己写的简介 ")).toEqual({
			zh: "我自己写的简介",
			source: "user",
			fresh: true,
			updatedAt: 1000,
		});
		const kept = await briefs.generate([{ ...scanpy, description: "changed" }]);
		expect(kept.status === "ok" && kept.results[0]?.brief?.zh).toBe("我自己写的简介");
		expect(complete).not.toHaveBeenCalled();
		expect(await briefs.set("skill:scanpy", "")).toBeNull();
		const regenerated = await briefs.generate([scanpy]);
		expect(regenerated.status === "ok" && regenerated.results[0]?.brief?.source).toBe("model");
	});

	it("keeps a user brief written while the model was still answering", async () => {
		const briefs = service(async () => {
			await briefs.set("skill:scanpy", "用户抢先写的");
			return "模型写的简介";
		});
		const result = await briefs.generate([scanpy]);
		expect(result.status === "ok" && result.results[0]?.brief?.zh).toBe("用户抢先写的");
	});

	it("returns unavailable without writing anything when no summary model is configured", async () => {
		const result = await service(async () => null).generate([scanpy]);
		expect(result).toEqual({ status: "unavailable" });
		await expect(readFile(files.path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("rejects invalid model output per item, reports model errors, and caps the batch", async () => {
		const outputs = ["第一行\n第二行", "This is an English sentence", "- 列表项", "单细胞数据分析"];
		const complete = vi.fn<SummaryCompletion>(async () => {
			const next = outputs.shift();
			if (next === undefined) throw new Error("provider offline");
			return next;
		});
		const items = Array.from({ length: RESOURCE_BRIEF_BATCH + 2 }, (_, i) => ({ ...scanpy, id: `s${i}` }));
		const result = await service(complete).generate(items);
		if (result.status !== "ok") throw new Error("expected ok");
		expect(result.results).toHaveLength(RESOURCE_BRIEF_BATCH);
		expect(result.results.slice(0, 3).map((r) => r.error)).toEqual(Array(3).fill("brief-rejected"));
		expect(result.results[3]?.brief?.zh).toBe("单细胞数据分析");
		expect(result.results[4]?.error).toBe("provider offline");
	});
});

describe("acceptBrief", () => {
	it("accepts one plain Chinese sentence and strips wrapping quotes", () => {
		expect(acceptBrief("「检索 PubMed 文献并整理引用」")).toBe("检索 PubMed 文献并整理引用");
		expect(acceptBrief("长".repeat(41))).toBeNull();
		expect(acceptBrief("# 标题")).toBeNull();
		expect(acceptBrief("")).toBeNull();
	});
});

describe("briefFingerprint", () => {
	it("tracks the authored description for skills but only the name for addresses", () => {
		const mcp: ResourceBriefInput = {
			kind: "mcp",
			id: "pubmed",
			name: "pubmed",
			description: "Search PubMed",
		};
		expect(briefFingerprint({ ...mcp, description: "npx -y pubmed-mcp" })).toBe(briefFingerprint(mcp));
		expect(briefFingerprint({ ...scanpy, description: "other" })).not.toBe(briefFingerprint(scanpy));
	});
});
