import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	compareWithBaseline,
	deriveExpected,
	evaluateCorpusEntries,
	extractMinConfidence,
	loadCorpusEntries,
	parseCorpusText,
} from "./decision-flywheel-eval.mjs";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(new URL("./decision-flywheel-eval.mjs", import.meta.url));

function makeEntry(overrides) {
	return {
		v: 2,
		traceId: "t-1",
		t: "2026-12-12T00:00:00.000Z",
		question: "bot-dispatch.v1",
		input: { message: "hash" },
		jev: {
			model: "laya-local/drone-laya-zh-en-v1",
			engine: "laya-local",
			source: "model",
			verdicts: { route: ["knowledge", 0.88] },
		},
		rawMinConfidence: 0.88,
		rawConfidences: { route: 0.88 },
		latencyMs: 42,
		domain: ["knowledge-base"],
		teacher: {
			model: "deepseek-flash",
			trigger: "gray-zone",
			licenseTier: "open-weights",
			expected: { route: "knowledge" },
			rationale: "clear",
		},
		outcome: null,
		...overrides,
	};
}

test("derives expected labels from outcome over teacher and extracts raw confidence", () => {
	const entry = makeEntry({
		question: "recall-gate.v1",
		jev: {
			model: "laya-local/drone-laya-zh-en-v1",
			engine: "laya-local",
			source: "model",
			verdicts: { needVault: [true, 0.9], needSessionRecall: [false, 0.8], needTemporal: [false, 0.7] },
		},
		rawMinConfidence: undefined,
		rawConfidences: { needVault: 0.9, needSessionRecall: 0.8, needTemporal: 0.7 },
		teacher: {
			model: "deepseek-flash",
			trigger: "gray-zone",
			licenseTier: "open-weights",
			expected: { needVault: false },
			rationale: "teacher",
		},
		outcome: { licenseTier: "user-outcome", calledKnowledgeSearch: true },
	});
	assert.deepEqual(deriveExpected(entry), { expected: { needVault: true }, labelSource: "outcome" });
	assert.equal(extractMinConfidence(entry), 0.7);
});

test("outcome derivation guards ambiguous negative actions and parses v1 rerank candidates", () => {
	const rejectedFallbackMem = makeEntry({
		question: "memory-write-gate.v1",
		jev: {
			model: "m",
			source: "fallback",
			verdicts: { worthMemory: [false, null], worthVault: [false, null] },
		},
		teacher: null,
		outcome: { licenseTier: "user-outcome", userAction: "rejected" },
	});
	assert.equal(deriveExpected(rejectedFallbackMem), undefined);

	const acceptedFallbackMem = {
		...rejectedFallbackMem,
		outcome: { licenseTier: "user-outcome", userAction: "accepted" },
	};
	assert.equal(deriveExpected(acceptedFallbackMem), undefined);

	const rejectedNoneRoute = makeEntry({
		jev: { model: "m", source: "model", verdicts: { route: ["none", 0.9] } },
		teacher: null,
		outcome: { licenseTier: "user-outcome", userAction: "rejected" },
	});
	assert.equal(deriveExpected(rejectedNoneRoute), undefined);

	const blankOverride = makeEntry({
		teacher: null,
		outcome: { licenseTier: "user-outcome", userAction: "overridden", targetRoute: "   " },
	});
	assert.equal(deriveExpected(blankOverride), undefined);

	const rerankV1 = makeEntry({
		v: 1,
		question: "recall-rerank.v1",
		input: { candidates: "c0[note-alpha]: foo\nc1[note-beta]: bar" },
		jev: { model: "m", source: "model", verdicts: { c0: [true, 0.9], c1: [false, 0.8] } },
		teacher: null,
		outcome: { licenseTier: "user-outcome", citedCandidates: ["note-alpha", ""] },
	});
	assert.deepEqual(deriveExpected(rerankV1), { expected: { c0: true, c1: false }, labelSource: "outcome" });
});

test("evaluates corpus v2 metrics per question and per domain and calibrates thresholds", () => {
	const entries = [
		makeEntry({ traceId: "1", rawMinConfidence: 0.92, latencyMs: 30 }),
		makeEntry({ traceId: "2", rawMinConfidence: 0.85, latencyMs: 40 }),
		makeEntry({ traceId: "3", rawMinConfidence: 0.81, latencyMs: 50 }),
		makeEntry({ traceId: "4", rawMinConfidence: 0.78, latencyMs: 60 }),
		makeEntry({ traceId: "5", rawMinConfidence: 0.76, latencyMs: 120 }),
		makeEntry({
			traceId: "6",
			rawMinConfidence: 0.52,
			latencyMs: 90,
			jev: {
				model: "laya-local/drone-laya-zh-en-v1",
				engine: "laya-local",
				source: "fallback",
				reason: "low-confidence",
				verdicts: { route: ["none", 0.52] },
			},
			teacher: {
				model: "deepseek-flash",
				trigger: "gray-zone",
				licenseTier: "open-weights",
				expected: { route: "literature" },
				rationale: "wrong",
			},
			domain: ["literature-web"],
		}),
		makeEntry({
			traceId: "7",
			question: "memory-write-gate.v1",
			jev: {
				model: "laya-local/drone-laya-zh-en-v1",
				engine: "laya-local",
				source: "model",
				verdicts: { worthMemory: [true, 0.84], worthVault: [false, 0.82] },
			},
			rawMinConfidence: 0.82,
			latencyMs: 55,
			domain: ["knowledge-base"],
			teacher: null,
			outcome: { licenseTier: "user-outcome", userAction: "accepted" },
		}),
	];

	const report = evaluateCorpusEntries(entries);
	assert.equal(report.byQuestion["bot-dispatch.v1"].total, 6);
	assert.equal(report.byQuestion["bot-dispatch.v1"].labeled, 6);
	assert.equal(report.byQuestion["bot-dispatch.v1"].accuracy, 0.8333);
	assert.equal(report.byQuestion["bot-dispatch.v1"].coverage, 0.8333);
	assert.equal(report.byQuestion["bot-dispatch.v1"].abstainRate, 0.1667);
	assert.equal(report.byQuestion["bot-dispatch.v1"].p95LatencyMs, 120);
	assert.equal(report.byQuestion["bot-dispatch.v1"].recommendedThreshold.reason, "calibrated");
	assert.ok(report.recommendations.byQuestion["bot-dispatch.v1"] >= 0.55);
	assert.equal(report.byDomain["knowledge-base"].total, 6);
	assert.equal(report.byDomain["literature-web"].total, 1);
});

test("low-precision-guard recomputes precision/coverage at guarded threshold and excludes unlabeled rows", () => {
	const wrong = Array.from({ length: 6 }, (_, i) =>
		makeEntry({
			traceId: `lp-${i}`,
			rawMinConfidence: 0.55,
			latencyMs: i === 0 ? 10 : undefined,
			teacher: {
				model: "deepseek-flash",
				trigger: "gray-zone",
				licenseTier: "open-weights",
				expected: { route: i < 2 ? "knowledge" : "literature" },
				rationale: "test",
			},
		}),
	);
	const unlabeled = makeEntry({ traceId: "unlabeled", teacher: null, outcome: null, latencyMs: undefined });
	const report = evaluateCorpusEntries([...wrong, unlabeled]);
	const q = report.byQuestion["bot-dispatch.v1"];
	assert.equal(q.total, 7);
	assert.equal(q.labeled, 6);
	assert.equal(q.accuracy, 0.3333);
	assert.equal(q.p50LatencyMs, 10);
	assert.equal(q.p95LatencyMs, 10);
	assert.deepEqual(q.recommendedThreshold, {
		threshold: 0.8,
		reason: "low-precision-guard",
		labeledSamples: 6,
		expectedPrecision: null,
		expectedCoverage: 0,
	});
	const empty = evaluateCorpusEntries([]);
	assert.equal(empty.byQuestion["bot-dispatch.v1"].recommendedThreshold.threshold, 0.7);
	assert.equal(empty.overall.accuracy, null);
	assert.equal(empty.overall.p50LatencyMs, null);
});

test("sanitizes sensitive metadata, deduplicates domains, and counts fallback error reasons", () => {
	const entry = makeEntry({
		jev: {
			model: "m",
			engine: "SECRET_USER_PROMPT_ENGINE",
			source: "fallback",
			reason: "timeout",
			verdicts: { route: ["private user text /Users/alice", null] },
		},
		errorKind: "sk-live-secret-token",
		domain: ["knowledge-base", "knowledge-base", "private user prompt", "constructor"],
		latencyMs: Number.POSITIVE_INFINITY,
		teacher: null,
		outcome: null,
	});
	const report = evaluateCorpusEntries([entry]);
	const serialized = JSON.stringify(report);
	assert.ok(!serialized.includes("SECRET_USER_PROMPT_ENGINE"));
	assert.ok(!serialized.includes("sk-live-secret-token"));
	assert.ok(!serialized.includes("private user prompt"));
	assert.ok(!serialized.includes("/Users/alice"));
	assert.equal(report.byDomain["knowledge-base"].total, 1);
	assert.equal(report.overall.errorCount, 1);
	assert.deepEqual(report.overall.engines, { unknown: 1 });
	assert.deepEqual(report.overall.errorKinds, {});
	assert.equal(report.overall.p95LatencyMs, null);
});

test("compareWithBaseline handles regressions, new questions, float boundaries, and malformed baselines", () => {
	const baseline = {
		overall: { accuracy: 0.9, abstainRate: 0.1, p95LatencyMs: 100 },
		byQuestion: {
			"bot-dispatch.v1": { accuracy: 0.92, abstainRate: 0.08, p95LatencyMs: 80 },
			"routine-screening.v1": { accuracy: 0.9, abstainRate: 0.1, p95LatencyMs: 100 },
		},
	};
	const worse = {
		overall: { accuracy: 0.82, abstainRate: 0.25, p95LatencyMs: 220 },
		byQuestion: {
			"bot-dispatch.v1": { accuracy: 0.85, abstainRate: 0.12, p95LatencyMs: 70 },
			"routine-screening.v1": { accuracy: 0.7, abstainRate: 0.1, p95LatencyMs: 100 },
		},
	};
	const result = compareWithBaseline(worse, baseline);
	assert.equal(result.passed, false);
	assert.ok(result.failures.some((f) => f.startsWith("routine-screening.v1: accuracy regressed")));

	const boundary = compareWithBaseline(
		{ overall: { accuracy: 0.15, abstainRate: 0.17, p95LatencyMs: 150 }, byQuestion: {} },
		{ overall: { accuracy: 0.17, abstainRate: 0.12, p95LatencyMs: 100 }, byQuestion: {} },
	);
	assert.equal(boundary.passed, true);

	assert.equal(compareWithBaseline(worse, null).passed, false);
	assert.equal(compareWithBaseline(worse, {}).passed, false);
});

test("loadCorpusEntries skips corrupt lines, non-JSONL files, and .jsonl directories across CRLF", async () => {
	const dir = await mkdtemp(join(tmpdir(), "flywheel-load-test-"));
	try {
		await writeFile(join(dir, "readme.txt"), "not jsonl\r\n", "utf8");
		await mkdir(join(dir, "subdir.jsonl"));
		const validLine = JSON.stringify(makeEntry({ question: "routine-screening.v1" }));
		await writeFile(
			join(dir, "mixed.jsonl"),
			`{corrupt json\r\nnull\r\n{"v":2,"question":"bad","jev":"nope"}\r\n${validLine}\r\n`,
			"utf8",
		);
		const loaded = await loadCorpusEntries(dir);
		assert.equal(loaded.files, 1);
		assert.equal(loaded.entries.length, 1);
		const report = evaluateCorpusEntries(loaded.entries);
		assert.equal(report.byQuestion["routine-screening.v1"].total, 1);
		assert.equal(parseCorpusText("").length, 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("CLI enforces --baseline regression gate, missing/malformed baseline, and missing flag values", async () => {
	const dir = await mkdtemp(join(tmpdir(), "flywheel-eval-test-"));
	try {
		const corpusFile = join(dir, "bot-dispatch.v1.jsonl");
		const baselineFile = join(dir, "baseline.json");
		const badBaseline = join(dir, "bad-baseline.json");
		const outFile = join(dir, "report.json");
		const entries = [
			makeEntry({
				traceId: "r-1",
				jev: {
					model: "laya-local/drone-laya-zh-en-v1",
					engine: "laya-local",
					source: "fallback",
					reason: "timeout",
					verdicts: { route: ["none", null] },
				},
				errorKind: "timeout",
				latencyMs: 500,
			}),
		];
		await writeFile(corpusFile, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
		await writeFile(
			baselineFile,
			JSON.stringify({
				overall: { accuracy: 0.95, abstainRate: 0.05, p95LatencyMs: 100 },
				byQuestion: { "bot-dispatch.v1": { accuracy: 0.95, abstainRate: 0.05, p95LatencyMs: 100 } },
			}),
			"utf8",
		);
		await writeFile(badBaseline, "{not-valid-json", "utf8");

		await assert.rejects(
			() =>
				execFileAsync(process.execPath, [
					SCRIPT_PATH,
					"--corpus",
					dir,
					"--baseline",
					baselineFile,
					"--out",
					outFile,
					"--quiet",
				]),
			(err) => err && err.code === 1,
		);
		const written = JSON.parse(await readFile(outFile, "utf8"));
		assert.equal(written.regression.passed, false);

		for (const argv of [
			[SCRIPT_PATH, "--corpus", dir, "--baseline", badBaseline, "--quiet"],
			[SCRIPT_PATH, "--corpus", dir, "--baseline", join(dir, "missing.json"), "--quiet"],
			[SCRIPT_PATH, "--corpus", dir, "--baseline"],
		]) {
			await assert.rejects(
				() => execFileAsync(process.execPath, argv),
				(err) => err && err.code === 1,
			);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
