import { describe, expect, it } from "vitest";
import { type ContextSource, estimateSegmentTokens, fixedSegments } from "./context-segments";

describe("context-segments: drone-memory deduplication (P1-11)", () => {
	const memoryBlock =
		"# 相关记忆\n- 2026-12-08 note：优先使用中文回复\n- 2026-12-08 change：修改 settings.ts";

	it("never double-counts drone-memory in both system and memory when replayed from messages", () => {
		const source: ContextSource = {
			messages: [
				{
					role: "system",
					content: "You are a research assistant.",
					sections: {
						tools: "<tools>\n- read\n</tools>",
						"drone-memory": memoryBlock,
						cwd: "<cwd>\n/p\n</cwd>",
					},
					timestamp: 1,
				},
			],
			systemPrompt: "",
			tools: [],
			memory: memoryBlock,
		};

		const segments = fixedSegments(source);
		const systemSegments = segments.filter((s) => s.category === "system");
		const memorySegments = segments.filter((s) => s.category === "memory");

		expect(systemSegments.map((s) => s.label)).toEqual(["preamble", "tools", "cwd"]);
		expect(systemSegments.some((s) => s.id === "sys:drone-memory")).toBe(false);
		expect(memorySegments).toHaveLength(3);
		expect(memorySegments.map((s) => s.text()).join("\n")).toContain("优先使用中文回复");
	});

	it("never double-counts <drone-memory> in rendered systemPrompt fallback", () => {
		const rendered = [
			"You are a research assistant.",
			"<tools>\n- read\n</tools>",
			`<drone-memory>\n${memoryBlock}\n</drone-memory>`,
			"<cwd>\n/p\n</cwd>",
		].join("\n\n");

		const source: ContextSource = {
			messages: [],
			systemPrompt: rendered,
			tools: [],
			memory: memoryBlock,
		};

		const segments = fixedSegments(source);
		expect(segments.filter((s) => s.category === "system").map((s) => s.label)).toEqual([
			"preamble",
			"tools",
			"cwd",
		]);
		expect(segments.filter((s) => s.category === "memory")).toHaveLength(3);
	});

	it("classifies drone-memory under memory (not system) even when source.memory is undefined", () => {
		const source: ContextSource = {
			messages: [
				{
					role: "system",
					content: "Preamble",
					sections: {
						"drone-memory": `<drone-memory>\n${memoryBlock}\n</drone-memory>`,
					},
					timestamp: 1,
				},
			],
			systemPrompt: "",
			tools: [],
			memory: undefined,
		};

		const segments = fixedSegments(source);
		expect(segments.filter((s) => s.category === "system").map((s) => s.label)).toEqual(["preamble"]);
		const memorySegs = segments.filter((s) => s.category === "memory");
		expect(memorySegs).toHaveLength(3);
		expect(memorySegs[0]?.text()).toBe("# 相关记忆");
	});
});

describe("estimateSegmentTokens: CJK & mixed text estimation (P1-11)", () => {
	it("converges Chinese token estimates (~1.6 chars/token) instead of underestimating by ~70% at 4 chars/token", () => {
		const zh = "上下文构成实时显示，中文内容的估算应当贴近真实分词器。".repeat(4); // 104 CJK/punctuation chars
		const naiveEnglish = Math.ceil(zh.length / 4);
		const estimated = estimateSegmentTokens(zh);

		expect(estimated).toBeGreaterThan(naiveEnglish * 2);
		// ~1.5–1.8 chars/token for pure CJK text
		expect(estimated).toBeGreaterThanOrEqual(Math.floor(zh.length / 1.8));
		expect(estimated).toBeLessThanOrEqual(Math.ceil(zh.length / 1.5));
	});

	it("keeps ASCII text at ~4 chars/token and handles mixed/empty text", () => {
		expect(estimateSegmentTokens("")).toBe(0);
		const en = "The quick brown fox jumps over the lazy dog."; // 44 ASCII chars
		expect(estimateSegmentTokens(en)).toBe(11);

		const mixed = "分析 RNA-seq differential expression 结果";
		const mixedEst = estimateSegmentTokens(mixed);
		expect(mixedEst).toBeGreaterThan(Math.ceil(mixed.length / 4));
		expect(mixedEst).toBeLessThan(mixed.length);
	});
});
