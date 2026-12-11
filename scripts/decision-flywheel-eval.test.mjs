import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
	compareWithBaseline,
	deriveExpected,
	evaluateCorpusEntries,
	extractMinConfidence,
	loadCorpusEntries,
} from "./decision-flywheel-eval.mjs";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = resolve("scripts/decision-flywheel-eval.mjs");

function makeEntry(overrides) {
	return {
		v: 2,
		traceId: "t-1",
		t: "2026-12-12T00:00:00.000Z",
		question: "bot-dispatch.v1",
		input: { message: "hash" },
		jev: {
			model: "laya-local/drone-laya-zh-en-v1",
			engine: "local-laya",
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
			engine: "local-laya",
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
				engine: "local-laya",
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
				engine: "local-laya",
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

test("compareWithBaseline detects accuracy, abstainRate, and latency regressions", () => {
	const baseline = {
		overall: { accuracy: 0.9, abstainRate: 0.1, p95LatencyMs: 100 },
		byQuestion: {
			"bot-dispatch.v1": { accuracy: 0.92, abstainRate: 0.08, p95LatencyMs: 80 },
		},
	};
	const worse = {
		overall: { accuracy: 0.82, abstainRate: 0.25, p95LatencyMs: 220 },
		byQuestion: {
			"bot-dispatch.v1": { accuracy: 0.85, abstainRate: 0.12, p95LatencyMs: 70 },
		},
	};
	const result = compareWithBaseline(worse, baseline);
	assert.equal(result.passed, false);
	assert.ok(result.failures.length >= 3);
});

test("CLI exits non-zero when corpus regresses against --baseline", async () => {
	const dir = await mkdtemp(join(tmpdir(), "flywheel-eval-test-"));
	try {
		const corpusFile = join(dir, "bot-dispatch.v1.jsonl");
		const baselineFile = join(dir, "baseline.json");
		const outFile = join(dir, "report.json");
		const entries = [
			makeEntry({
				traceId: "r-1",
				jev: {
					model: "laya-local/drone-laya-zh-en-v1",
					engine: "local-laya",
					source: "fallback",
					reason: "error",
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
		const loaded = await loadCorpusEntries(dir);
		assert.equal(loaded.entries.length, 1);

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
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
