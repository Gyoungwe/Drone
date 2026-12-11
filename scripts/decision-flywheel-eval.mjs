#!/usr/bin/env node
/** Offline decision-flywheel evaluator & threshold calibrator (v1/v2 corpus JSONL + baseline gate). */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isMainModule } from "./is-main-module.mjs";

export const CORE_QUESTIONS = Object.freeze([
	"bot-dispatch.v1",
	"recall-gate.v1",
	"recall-rerank.v1",
	"memory-write-gate.v1",
]);

const DEFAULT_THRESHOLDS = Object.freeze({
	"bot-dispatch.v1": 0.6,
	"recall-gate.v1": 0.7,
	"recall-rerank.v1": 0.65,
	"memory-write-gate.v1": 0.75,
});

const THRESHOLD_GRID = [0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9];
const MIN_CALIBRATION_LABELS = 5;
const SCORE_TOLERANCE = 0.25;

const round4 = (v) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10_000) / 10_000);
const isObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));

function percentile(values, ratio) {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return (
		Math.round(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))] * 100) /
		100
	);
}

const verdictMatches = (expected, actual) =>
	typeof expected === "number" && typeof actual === "number"
		? Math.abs(expected - actual) <= SCORE_TOLERANCE
		: expected === actual;

function deriveOutcomeExpected(entry) {
	const out = entry.outcome;
	if (!isObj(out)) return undefined;
	if (isObj(out.expected) && Object.keys(out.expected).length > 0) return out.expected;
	if (entry.question === "recall-gate.v1") {
		const res = {};
		if (typeof out.calledKnowledgeSearch === "boolean") res.needVault = out.calledKnowledgeSearch;
		if (typeof out.calledHarnessRecall === "boolean") res.needSessionRecall = out.calledHarnessRecall;
		if (typeof out.calledTemporalRecall === "boolean") res.needTemporal = out.calledTemporalRecall;
		return Object.keys(res).length > 0 ? res : undefined;
	}
	if (entry.question === "recall-rerank.v1" && Array.isArray(out.citedCandidates)) {
		const slots = out.candidateSlots ?? {};
		const keys = Object.keys(slots).filter((k) => /^c\d+$/u.test(k));
		if (keys.length === 0) return undefined;
		const cited = new Set(out.citedCandidates.map((c) => String(c).trim().toLowerCase()));
		return Object.fromEntries(keys.map((k) => [k, cited.has(String(slots[k]).trim().toLowerCase())]));
	}
	if (entry.question === "memory-write-gate.v1" && out.userAction) {
		const wm = entry.jev?.verdicts?.worthMemory?.[0] === true;
		const wv = entry.jev?.verdicts?.worthVault?.[0] === true;
		if (out.userAction === "accepted" || out.userAction === "edited") {
			return { worthMemory: wm, worthVault: wv };
		}
		if (["rejected", "dismissed", "ignored"].includes(out.userAction)) {
			return { worthMemory: false, worthVault: false };
		}
	}
	if (entry.question === "bot-dispatch.v1" && out.userAction) {
		const rawRoute = entry.jev?.verdicts?.route?.[0];
		if (out.userAction === "accepted" && typeof rawRoute === "string") return { route: rawRoute };
		if (out.userAction === "overridden" && typeof out.targetRoute === "string") {
			return { route: out.targetRoute.trim() };
		}
		if (["rejected", "dismissed", "ignored"].includes(out.userAction)) return { route: "none" };
	}
	return undefined;
}

export function deriveExpected(entry) {
	const fromOutcome = deriveOutcomeExpected(entry);
	if (fromOutcome) return { expected: fromOutcome, labelSource: "outcome" };
	const teacher = entry.teacher?.expected;
	if (teacher && typeof teacher === "object" && Object.keys(teacher).length > 0) {
		return { expected: teacher, labelSource: "teacher" };
	}
	return undefined;
}

export function extractMinConfidence(entry) {
	if (typeof entry.rawMinConfidence === "number" && Number.isFinite(entry.rawMinConfidence))
		return entry.rawMinConfidence;
	const rawValues = entry.rawConfidences
		? Object.values(entry.rawConfidences).filter((v) => typeof v === "number" && Number.isFinite(v))
		: [];
	if (rawValues.length > 0) return Math.min(...rawValues);
	const verdictValues = Object.values(entry.jev?.verdicts ?? {})
		.map((v) => (Array.isArray(v) ? v[1] : null))
		.filter((v) => typeof v === "number" && Number.isFinite(v));
	return verdictValues.length > 0 ? Math.min(...verdictValues) : null;
}

function normalizeDomains(entry) {
	if (Array.isArray(entry.domain) && entry.domain.length > 0) {
		return entry.domain.map((d) => String(d).trim()).filter(Boolean);
	}
	if (typeof entry.domain === "string" && entry.domain.trim()) return [entry.domain.trim()];
	const route = entry.jev?.verdicts?.route?.[0];
	if (entry.question === "bot-dispatch.v1" && typeof route === "string" && route.trim())
		return [route.trim()];
	return ["unassigned"];
}

function isCorrectPrediction(entry, expected) {
	const verdicts = entry.jev?.verdicts ?? {};
	return Object.entries(expected).every(
		([k, v]) => Array.isArray(verdicts[k]) && verdictMatches(v, verdicts[k][0]),
	);
}

function recommendThreshold(records, defaultThreshold) {
	const scored = records.filter((r) => r.labeled && r.minConfidence !== null);
	if (scored.length < MIN_CALIBRATION_LABELS) {
		return {
			threshold: defaultThreshold,
			reason: "insufficient-labels",
			labeledSamples: scored.length,
			expectedPrecision: null,
			expectedCoverage: null,
		};
	}
	let best = null;
	for (const threshold of THRESHOLD_GRID) {
		const accepted = scored.filter((r) => r.minConfidence >= threshold);
		const coverage = accepted.length / scored.length;
		const precision = accepted.length > 0 ? accepted.filter((r) => r.rawCorrect).length / accepted.length : 0;
		const score = (precision >= 0.85 ? 1 : 0) + precision * 0.8 + coverage * 0.2;
		if (!best || score > best.score || (score === best.score && threshold > best.threshold)) {
			best = { threshold, precision, coverage, score };
		}
	}
	const lowPrec = best.precision < 0.5;
	return {
		threshold: lowPrec ? Math.max(defaultThreshold, 0.8) : best.threshold,
		reason: lowPrec ? "low-precision-guard" : "calibrated",
		labeledSamples: scored.length,
		expectedPrecision: round4(best.precision),
		expectedCoverage: round4(best.coverage),
	};
}

function summarizeBucket(records, defaultThreshold) {
	const total = records.length;
	const modelCount = records.filter((r) => r.source === "model").length;
	const labeled = records.filter((r) => r.labeled);
	const correctModel = labeled.filter((r) => r.source === "model" && r.rawCorrect).length;
	const correctRaw = labeled.filter((r) => r.rawCorrect).length;
	const latencies = records.map((r) => r.latencyMs).filter((v) => typeof v === "number" && v >= 0);
	const engines = {};
	const errorKinds = {};
	for (const r of records) {
		engines[r.engine || "unknown"] = (engines[r.engine || "unknown"] ?? 0) + 1;
		if (r.errorKind) errorKinds[r.errorKind] = (errorKinds[r.errorKind] ?? 0) + 1;
	}
	return {
		total,
		labeled: labeled.length,
		modelCount,
		fallbackCount: total - modelCount,
		errorCount: records.filter((r) => Boolean(r.errorKind) || r.reason === "error").length,
		accuracy: labeled.length > 0 ? round4(correctModel / labeled.length) : null,
		rawAccuracy: labeled.length > 0 ? round4(correctRaw / labeled.length) : null,
		coverage: total > 0 ? round4(modelCount / total) : null,
		abstainRate: total > 0 ? round4((total - modelCount) / total) : null,
		p50LatencyMs: percentile(latencies, 0.5),
		p95LatencyMs: percentile(latencies, 0.95),
		engines,
		errorKinds,
		recommendedThreshold: recommendThreshold(records, defaultThreshold),
	};
}

export function parseCorpusText(rawText) {
	const entries = [];
	for (const line of String(rawText ?? "").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const p = JSON.parse(trimmed);
			if ((p.v === 1 || p.v === 2) && typeof p.question === "string" && p.jev) entries.push(p);
		} catch {
			// Skip corrupt JSONL line.
		}
	}
	return entries;
}

export async function loadCorpusEntries(corpusPath) {
	const resolved = resolve(corpusPath);
	const info = await stat(resolved);
	const files = info.isDirectory()
		? (await readdir(resolved))
				.filter((n) => n.endsWith(".jsonl"))
				.sort()
				.map((n) => join(resolved, n))
		: [resolved];
	const entries = [];
	for (const file of files) entries.push(...parseCorpusText(await readFile(file, "utf8")));
	return { files: files.length, entries };
}

export function evaluateCorpusEntries(entries) {
	const records = entries.map((entry) => {
		const derived = deriveExpected(entry);
		const labeled = Boolean(derived);
		return {
			question: entry.question,
			domains: normalizeDomains(entry),
			source: entry.jev?.source === "model" ? "model" : "fallback",
			reason: entry.jev?.reason ?? null,
			engine: entry.jev?.engine ?? "unknown",
			latencyMs: typeof entry.latencyMs === "number" ? entry.latencyMs : null,
			errorKind: entry.errorKind ?? null,
			minConfidence: extractMinConfidence(entry),
			labeled,
			labelSource: derived?.labelSource ?? null,
			rawCorrect: labeled ? isCorrectPrediction(entry, derived.expected) : false,
		};
	});

	const byQuestion = {};
	const recommendedByQuestion = {};
	for (const question of CORE_QUESTIONS) {
		const summary = summarizeBucket(
			records.filter((r) => r.question === question),
			DEFAULT_THRESHOLDS[question],
		);
		byQuestion[question] = summary;
		recommendedByQuestion[question] = summary.recommendedThreshold.threshold;
	}

	const domainMap = new Map();
	for (const record of records) {
		for (const domain of record.domains) {
			const list = domainMap.get(domain) ?? [];
			list.push(record);
			domainMap.set(domain, list);
		}
	}
	const byDomain = {};
	const recommendedByDomain = {};
	for (const domain of [...domainMap.keys()].sort()) {
		const summary = summarizeBucket(domainMap.get(domain), 0.65);
		byDomain[domain] = summary;
		recommendedByDomain[domain] = summary.recommendedThreshold.threshold;
	}

	return {
		schema: 1,
		kind: "decision-flywheel-eval",
		generatedAt: new Date().toISOString(),
		overall: summarizeBucket(records, 0.65),
		byQuestion,
		byDomain,
		recommendations: { byQuestion: recommendedByQuestion, byDomain: recommendedByDomain },
	};
}

export function compareWithBaseline(report, baseline, options = {}) {
	const maxAccuracyDrop = options.maxAccuracyDrop ?? 0.02;
	const maxAbstainIncrease = options.maxAbstainIncrease ?? 0.05;
	const maxLatencyRatio = options.maxLatencyRatio ?? 1.5;
	const failures = [];
	const check = (label, cur, base) => {
		if (!cur || !base) return;
		if (cur.accuracy !== null && base.accuracy !== null && cur.accuracy + maxAccuracyDrop < base.accuracy) {
			failures.push(`${label}: accuracy regressed (${cur.accuracy} < ${base.accuracy})`);
		}
		if (
			cur.abstainRate !== null &&
			base.abstainRate !== null &&
			cur.abstainRate - maxAbstainIncrease > base.abstainRate
		) {
			failures.push(`${label}: abstainRate regressed (${cur.abstainRate} > ${base.abstainRate})`);
		}
		if (
			cur.p95LatencyMs !== null &&
			base.p95LatencyMs !== null &&
			base.p95LatencyMs > 0 &&
			cur.p95LatencyMs > base.p95LatencyMs * maxLatencyRatio
		) {
			failures.push(
				`${label}: p95LatencyMs regressed (${cur.p95LatencyMs} > ${base.p95LatencyMs} * ${maxLatencyRatio})`,
			);
		}
	};
	check("overall", report.overall, baseline.overall);
	for (const question of CORE_QUESTIONS)
		check(question, report.byQuestion?.[question], baseline.byQuestion?.[question]);
	return { passed: failures.length === 0, failures };
}

function parseArgs(argv) {
	const args = { corpus: null, baseline: null, out: null, quiet: false };
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === "--corpus") args.corpus = argv[++i];
		else if (argv[i] === "--baseline") args.baseline = argv[++i];
		else if (argv[i] === "--out") args.out = argv[++i];
		else if (argv[i] === "--quiet") args.quiet = true;
	}
	return args;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	if (!args.corpus) {
		console.error(
			"Usage: node scripts/decision-flywheel-eval.mjs --corpus <dir|file> [--baseline <json>] [--out <json>]",
		);
		process.exit(2);
	}
	const { files, entries } = await loadCorpusEntries(args.corpus);
	const report = evaluateCorpusEntries(entries);
	report.corpusFiles = files;
	if (args.baseline) {
		const baseline = JSON.parse(await readFile(resolve(args.baseline), "utf8"));
		report.regression = compareWithBaseline(report, baseline);
	}
	const json = `${JSON.stringify(report, null, 2)}\n`;
	if (args.out) {
		const outPath = resolve(args.out);
		await mkdir(dirname(outPath), { recursive: true });
		await writeFile(outPath, json, "utf8");
	}
	if (!args.quiet) process.stdout.write(json);
	if (report.regression && !report.regression.passed) process.exit(1);
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
