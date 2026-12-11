import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { type BoolClassifier, rerankCandidates } from "./recall-candidates.ts";
import type { RecallCandidateItem } from "./recall-types.ts";

const request = "新辅助治疗肺肠轴靶标基因";

function makePi(): ExtensionAPI {
	return {
		events: { emit: () => undefined },
	} as unknown as ExtensionAPI;
}

function classifier(value: boolean, confidence: number): BoolClassifier {
	return async (_state, questions) =>
		Object.fromEntries(Object.keys(questions).map((key) => [key, { value, confidence }]));
}

describe("dual-signal recall reranking", () => {
	it("rejects a high model confidence for an unscoped, lexically unrelated release note", async () => {
		const candidate: RecallCandidateItem = {
			id: "release",
			title: "Release notes v0.1.17",
			summary: "Version bump and packaging fixes.",
			source: "vault",
		};
		const result = await rerankCandidates(
			makePi(),
			"test/model",
			"hosted-jev",
			classifier(true, 0.9867),
			true,
			request,
			[candidate],
		);
		expect(result.selected).toEqual([]);
		expect(result.summary).toMatchObject({ modelConfidence: 0.9867, fallbackReason: "no-dual-signal" });
	});

	it("requires relevant=true and then accepts lexical or verified project ownership", async () => {
		const relevant: RecallCandidateItem = {
			id: "axis",
			title: "候选基因分析",
			summary: "新辅助治疗后的肺肠轴关联与靶标基因。",
			source: "vault",
		};
		const scoped: RecallCandidateItem = {
			id: "project",
			summary: "当前项目明确归属的分析记录。",
			source: "memory",
			projectScoped: true,
		};
		const notRelevant = await rerankCandidates(
			makePi(),
			"test/model",
			"hosted-jev",
			classifier(false, 0.99),
			true,
			request,
			[scoped],
		);
		expect(notRelevant.selected).toEqual([]);

		const selected = await rerankCandidates(
			makePi(),
			"test/model",
			"hosted-jev",
			classifier(true, 0.91),
			true,
			request,
			[relevant, scoped],
		);
		expect(selected.selected.map((item) => item.id)).toEqual(["axis", "project"]);
	});
});
