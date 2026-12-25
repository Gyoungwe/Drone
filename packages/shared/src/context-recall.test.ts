import { describe, expect, it } from "vitest";
import { CONTEXT_RECALL_CUSTOM_TYPE, contextRecallDisplay, decodeContextRecall } from "./context-recall";
import type { RouteHint } from "./route-hint";
import { buildChatRows, emptyTranscript, groupProcessRows, reduceEvent } from "./transcript";

describe("context-recall codec", () => {
	it("decodes valid payloads and rejects zero-hit or malformed entries", () => {
		expect(
			decodeContextRecall({
				durableCount: 2,
				observationCount: 1,
				knowledgeCount: 1,
				memoryTitles: ["绘图口径", "修改 plot.R"],
				knowledgeItems: [{ path: "tximport-release-vignette", title: "tximport 指南" }],
			}),
		).toEqual({
			durableCount: 2,
			observationCount: 1,
			knowledgeCount: 1,
			memoryTitles: ["绘图口径", "修改 plot.R"],
			knowledgeItems: [{ path: "tximport-release-vignette", title: "tximport 指南" }],
		});
		expect(
			decodeContextRecall({
				durableCount: 0,
				observationCount: 0,
				knowledgeCount: 0,
				memoryTitles: [],
				knowledgeItems: [],
			}),
		).toBeUndefined();
		expect(decodeContextRecall({ durableCount: -1, observationCount: 0, knowledgeCount: 0 })).toBeUndefined();
		expect(
			contextRecallDisplay({
				role: "custom",
				customType: CONTEXT_RECALL_CUSTOM_TYPE,
				details: {
					durableCount: 1,
					observationCount: 0,
					knowledgeCount: 0,
					memoryTitles: ["项目约定"],
					knowledgeItems: [],
				},
				timestamp: 123,
			}),
		).toEqual({
			id: "context-recall-123",
			timestamp: 123,
			recall: {
				durableCount: 1,
				observationCount: 0,
				knowledgeCount: 0,
				memoryTitles: ["项目约定"],
				knowledgeItems: [],
			},
		});
	});
});

describe("context-recall noise filtering", () => {
	it("filters raw shell commands, long JSON, and multiline noise while deduplicating items", () => {
		expect(
			decodeContextRecall({
				durableCount: 2,
				observationCount: 1,
				knowledgeCount: 2,
				memoryTitles: [
					"绘图口径",
					"python3 script.py",
					"chmod +x run.sh",
					"cd /tmp && ls",
					"```bash\npython3 x.py\n```",
					`{"longJson": "${"a".repeat(180)}"}`,
					"Summary\npython3 run.py",
					"绘图口径",
					"修改 plot.R",
				],
				knowledgeItems: [
					{ path: "notes/a.md", title: "Note A" },
					{ path: "notes/a.md", title: "Note A" },
					{ path: "notes/b.md", title: "Note B" },
				],
			}),
		).toEqual({
			durableCount: 2,
			observationCount: 1,
			knowledgeCount: 2,
			memoryTitles: ["绘图口径", "修改 plot.R"],
			knowledgeItems: [
				{ path: "notes/a.md", title: "Note A" },
				{ path: "notes/b.md", title: "Note B" },
			],
		});
	});
});

describe("context-recall all-noisy and count-only boundaries", () => {
	it("returns undefined or zeroes memory counts when all explicit memoryTitles are noisy", () => {
		expect(
			decodeContextRecall({
				durableCount: 0,
				observationCount: 2,
				knowledgeCount: 0,
				memoryTitles: ["python3 script.py", "chmod +x run.sh"],
				knowledgeItems: [],
			}),
		).toBeUndefined();

		expect(
			decodeContextRecall({
				durableCount: 1,
				observationCount: 2,
				knowledgeCount: 1,
				memoryTitles: ["python3 script.py", "cd /tmp && ls"],
				knowledgeItems: [{ path: "notes/qc.md", title: "QC 阈值" }],
			}),
		).toEqual({
			durableCount: 0,
			observationCount: 0,
			knowledgeCount: 1,
			memoryTitles: [],
			knowledgeItems: [{ path: "notes/qc.md", title: "QC 阈值" }],
		});
	});

	it("retains aggregate counts on legacy count-only payloads with empty memoryTitles", () => {
		expect(
			decodeContextRecall({
				durableCount: 2,
				observationCount: 1,
				knowledgeCount: 0,
				memoryTitles: [],
				knowledgeItems: [],
			}),
		).toEqual({
			durableCount: 2,
			observationCount: 1,
			knowledgeCount: 0,
			memoryTitles: [],
			knowledgeItems: [],
		});
	});
});

describe("context-recall PM-474 degradation fields", () => {
	it("preserves degradedToLexical and embeddingUnavailableReason with strict type guards", () => {
		expect(
			decodeContextRecall({
				durableCount: 0,
				observationCount: 0,
				knowledgeCount: 1,
				memoryTitles: [],
				knowledgeItems: [{ path: "notes/ih.md", title: "IH involution" }],
				degradedToLexical: true,
				embeddingUnavailableReason: "  model weights\nnot downloaded  ",
				recallRerank: {
					totalCandidates: 4,
					keptCount: 1,
					degradedToLexical: true,
					embeddingUnavailableReason: "timeout",
				},
			}),
		).toEqual({
			durableCount: 0,
			observationCount: 0,
			knowledgeCount: 1,
			memoryTitles: [],
			knowledgeItems: [{ path: "notes/ih.md", title: "IH involution" }],
			degradedToLexical: true,
			embeddingUnavailableReason: "model weights not downloaded",
			recallRerank: {
				totalCandidates: 4,
				keptCount: 1,
				degradedToLexical: true,
				embeddingUnavailableReason: "timeout",
			},
		});

		expect(
			decodeContextRecall({
				durableCount: 1,
				observationCount: 0,
				knowledgeCount: 0,
				memoryTitles: ["偏好"],
				knowledgeItems: [],
				degradedToLexical: "yes",
				embeddingUnavailableReason: "   ",
				recallRerank: {
					totalCandidates: 2,
					keptCount: 1,
					degradedToLexical: 1,
					embeddingUnavailableReason: 404,
				},
			}),
		).toEqual({
			durableCount: 1,
			observationCount: 0,
			knowledgeCount: 0,
			memoryTitles: ["偏好"],
			knowledgeItems: [],
			recallRerank: {
				totalCandidates: 2,
				keptCount: 1,
			},
		});
	});
});

describe("context-recall Harness V2 & control-char stripping", () => {
	it("decodes Harness V2 buildContextRecallEntry payloads without durableCount/observationCount and strips ANSI/C0", () => {
		expect(
			decodeContextRecall({
				knowledgeCount: 1,
				memoryTitles: ["血管瘤偏好"],
				knowledgeItems: [{ path: "notes/ih.md", title: "IH involution pathways" }],
				engine: "laya-local",
				recallGate: { needVault: true, needSessionRecall: true, needTemporal: false },
				recallRerank: {
					totalCandidates: 3,
					keptCount: 1,
					titles: ["IH involution pathways"],
					degradedToLexical: true,
					embeddingUnavailableReason: "err\u0000nul\u001b[31mansi\u007fdel",
				},
				degradedToLexical: true,
				embeddingUnavailableReason: "\u0000\u001b[31m\u007f",
			}),
		).toEqual({
			durableCount: 1,
			observationCount: 0,
			knowledgeCount: 1,
			memoryTitles: ["血管瘤偏好"],
			knowledgeItems: [{ path: "notes/ih.md", title: "IH involution pathways" }],
			engine: "laya-local",
			recallGate: { needVault: true, needSessionRecall: true, needTemporal: false },
			recallRerank: {
				totalCandidates: 3,
				keptCount: 1,
				titles: ["IH involution pathways"],
				degradedToLexical: true,
				embeddingUnavailableReason: "errnulansidel",
			},
			degradedToLexical: true,
		});
	});
});

describe("context-recall transcript grouping", () => {
	it("appends context_recall idempotently and groups Jev + recall into a ProcessSegment even without tools", () => {
		const recall = {
			durableCount: 2,
			observationCount: 1,
			knowledgeCount: 1,
			memoryTitles: ["绘图口径"],
			knowledgeItems: [{ path: "qc-note", title: "质控笔记" }],
		};
		let state = reduceEvent(emptyTranscript(), { type: "context_recall", recall, timestamp: 100 });
		state = reduceEvent(state, { type: "context_recall", recall, timestamp: 100 });
		expect(state.messages).toHaveLength(1);

		const jevRoute: RouteHint = {
			domains: ["single-cell-omics"],
			source: "jev",
			confidence: 0.9,
			named: ["scRNA-seq"],
			text: "路由至单细胞领域",
		};
		const withJev = {
			...state,
			messages: [
				{
					kind: "assistant" as const,
					id: "r1",
					text: "",
					thinking: "",
					tools: [],
					timestamp: 90,
					route: jevRoute,
				},
				...state.messages,
			],
		};
		const grouped = groupProcessRows(buildChatRows(withJev, "s1", 200));
		expect(grouped).toHaveLength(1);
		expect(grouped[0]?.kind).toBe("process");
		if (grouped[0]?.kind === "process") {
			expect(grouped[0].rows).toHaveLength(2);
		}
	});

	it("keeps non-jev rule routes hidden without producing an empty ProcessSegment", () => {
		const ruleRoute: RouteHint = {
			domains: ["genomics"],
			source: "rule",
			confidence: 0.95,
			named: [],
			text: "rule hint",
		};
		const state = {
			...emptyTranscript(),
			messages: [
				{
					kind: "assistant" as const,
					id: "r-rule",
					text: "",
					thinking: "",
					tools: [],
					timestamp: 50,
					route: ruleRoute,
				},
			],
		};
		const grouped = groupProcessRows(buildChatRows(state, "s1", 100));
		expect(grouped).toHaveLength(1);
		expect(grouped[0]?.kind).toBe("message");
	});
});
