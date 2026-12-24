import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { type BoolClassifier, collectCoarseCandidates, rerankCandidates } from "./recall-candidates.ts";
import {
	type RecallCandidateItem,
	type RecallCandidatesRequest,
	VAULT_CANDIDATES_CHANNEL,
} from "./recall-types.ts";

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
			source: "vault",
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

describe("P2-2: recall-candidates cross-project isolation & sanitization", () => {
	it("blocks other-project candidates and strips raw shell commands and task_failure_context", async () => {
		const listeners: Array<(payload: unknown) => void> = [];
		const pi = {
			events: {
				on: (channel: string, fn: (payload: unknown) => void) => {
					if (channel === VAULT_CANDIDATES_CHANNEL) listeners.push(fn);
				},
				emit: (channel: string, payload: unknown) => {
					if (channel === VAULT_CANDIDATES_CHANNEL) {
						for (const fn of listeners) fn(payload);
					}
				},
			},
		} as unknown as ExtensionAPI;

		pi.events.on(VAULT_CANDIDATES_CHANNEL, (raw) => {
			const req = raw as RecallCandidatesRequest;
			expect(req.cwd).toBe("/tmp/test-project");
			req.add([
				{
					id: "foreign-1",
					title: "旌蛉文章汇总",
					summary: 'cd "/Users/alice/旌蛉文章" && python3 plot.py',
					source: "vault",
					matchedScope: "other-project",
					projectPath: "/Users/alice/旌蛉文章",
				},
				{
					id: "foreign-2",
					title: "Other project note",
					summary: "Another project analysis",
					source: "vault",
					projectPath: "/tmp/other-project",
				},
				{
					id: "current-noisy",
					title: "改稿占位符偏好",
					summary: [
						"改稿时保留原文占位符。",
						'cd "/Users/alice/test-project" && python3 run.py',
						'[task_failure_context: host observations {"stderr":"boom"}]',
					].join("\n"),
					source: "vault",
					projectScoped: true,
					projectPath: "/tmp/test-project",
				},
			]);
		});

		const res = await collectCoarseCandidates(
			pi,
			[],
			"改稿占位符",
			{ needVault: true, needSessionRecall: false, needTemporal: false },
			500,
			{ cwd: "/tmp/test-project" },
			{ includeLocal: false },
		);
		expect(res.candidates.map((c) => c.id)).toEqual(["current-noisy"]);
		expect(res.candidates[0]?.summary).toBe("改稿时保留原文占位符。");
	});
});
