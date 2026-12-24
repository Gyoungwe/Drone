import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { type BoolClassifier, collectCoarseCandidates, rerankCandidates } from "./recall-candidates.ts";
import {
	type RecallCandidateItem,
	type RecallCandidatesRequest,
	VAULT_CANDIDATES_CHANNEL,
} from "./recall-types.ts";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

function makeVaultBus(items: RecallCandidateItem[]): ExtensionAPI {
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
		(raw as RecallCandidatesRequest).add(items);
	});
	return pi;
}

function buildAdversarialCandidates(
	realProj: string,
	realSecret: string,
	symlinkProj: string,
): RecallCandidateItem[] {
	return [
		{
			id: "prefix-secret",
			title: "Secret sibling",
			summary: "Secret sibling data",
			source: "vault",
			projectPath: realSecret,
		},
		{
			id: "root-path",
			title: "Root leaked",
			summary: "Root path candidate",
			source: "vault",
			projectPath: "/",
		},
		{
			id: "unverified-project",
			title: "Unverified",
			summary: "Missing projectPath",
			source: "vault",
			scope: "project",
		},
		{
			id: "noisy-title-only",
			title: 'cd "/Users/alice/secret" && python3 leak.py',
			summary: '[task_failure_context: {"code": 1}]',
			source: "vault",
			projectPath: realProj,
		},
		{
			id: "same-via-symlink-slash",
			title: "Current project note",
			summary: "Valid note for proj",
			source: "vault",
			projectScoped: true,
			projectPath: `${symlinkProj}/`,
		},
		{
			id: "shared-global",
			title: "Shared protocol",
			summary: "Shared global protocol note",
			source: "vault",
			scope: "shared",
		},
	];
}

describe("P2-2: recall-candidates boundary isolation", () => {
	it("blocks prefix-collision (/tmp/proj vs /tmp/proj-secret), root (/), missing cwd, and resolves symlinks/slashes", async () => {
		const root = mkdtempSync(join(tmpdir(), "recall-iso-"));
		tempDirs.push(root);
		const realProj = join(realpathSync.native(root), "proj");
		const realSecret = join(realpathSync.native(root), "proj-secret");
		const symlinkProj = join(root, "proj-link");
		mkdirSync(realProj, { recursive: true });
		mkdirSync(realSecret, { recursive: true });
		symlinkSync(realProj, symlinkProj);

		const items = buildAdversarialCandidates(realProj, realSecret, symlinkProj);
		const res = await collectCoarseCandidates(
			makeVaultBus(items),
			[],
			"proj protocol",
			{ needVault: true, needSessionRecall: false, needTemporal: false },
			500,
			{ cwd: realProj },
			{ includeLocal: false },
		);
		expect(res.candidates.map((c) => c.id).sort()).toEqual(["same-via-symlink-slash", "shared-global"]);

		const noCwdRes = await collectCoarseCandidates(
			makeVaultBus(items),
			[],
			"proj protocol",
			{ needVault: true, needSessionRecall: false, needTemporal: false },
			500,
			{},
			{ includeLocal: false },
		);
		expect(noCwdRes.candidates.map((c) => c.id)).toEqual(["shared-global"]);
	});
});

describe("Carbon R1: recall-candidates root/empty cwd & AbortSignal", () => {
	it("blocks root cwd '/', empty cwd projectScoped leaks, unverified project rerank, and honors AbortSignal", async () => {
		const rootAndScoped: RecallCandidateItem[] = [
			{
				id: "root-match",
				title: "Root",
				summary: "proj protocol",
				source: "vault",
				scope: "project",
				projectPath: "/",
			},
			{
				id: "scoped-no-path",
				title: "Scoped",
				summary: "proj protocol",
				source: "vault",
				scope: "project",
				projectScoped: true,
			},
			{ id: "shared-ok", title: "Shared", summary: "proj protocol", source: "vault", scope: "shared" },
		];
		for (const cwd of ["/", ""]) {
			const res = await collectCoarseCandidates(
				makeVaultBus(rootAndScoped),
				[],
				"proj protocol",
				{ needVault: true, needSessionRecall: false, needTemporal: false },
				500,
				{ cwd },
				{ includeLocal: false },
			);
			expect(res.candidates.map((c) => c.id)).toEqual(["shared-ok"]);
		}

		const unverifiedProj: RecallCandidateItem = {
			id: "unverified-proj",
			title: "新辅助治疗肺肠轴靶标基因",
			summary: "新辅助治疗肺肠轴靶标基因",
			source: "vault",
			scope: "project",
		};
		const reranked = await rerankCandidates(
			makePi(),
			"test/model",
			"hosted-jev",
			classifier(true, 0.95),
			true,
			request,
			[unverifiedProj],
		);
		expect(reranked.selected).toEqual([]);

		const ac = new AbortController();
		ac.abort();
		const aborted = await rerankCandidates(
			makePi(),
			"test/model",
			"hosted-jev",
			classifier(true, 0.95),
			true,
			request,
			[unverifiedProj],
			1_000,
			ac.signal,
		);
		expect(aborted.selected).toEqual([]);
		expect(aborted.summary?.fallbackReason).toBe("aborted");
		expect(aborted.summary?.errorKind).toBe("aborted");
	});
});
