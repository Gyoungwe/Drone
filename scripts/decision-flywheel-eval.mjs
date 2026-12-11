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
const DEFAULT_T = Object.freeze({
	"tool-risk.v1": 0.8,
	"bot-dispatch.v1": 0.7,
	"routine-screening.v1": 0.6,
	"recall-gate.v1": 0.7,
	"recall-rerank.v1": 0.65,
	"memory-write-gate.v1": 0.75,
});
const GRID = [0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9];
const SAFE_ENGINES = new Set(["laya-local", "hosted-jev", "rule"]);
const SAFE_ERRORS = new Set(
	"timeout budget_exhausted parse_error model_unavailable aborted unknown".split(" "),
);
const ERR_REASONS = new Set(["error", "network", "timeout", "http-error", "malformed"]);
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const DOMAIN_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i;
const ROUTE_RE = /^[a-z0-9][a-z0-9/_-]{0,63}$/i;
const QUESTION_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const [FALLBACK_T, MIN_LABELS, SCORE_TOL, MAX_RERANK, EPS] = [0.65, 5, 0.25, 12, 1e-9];

const isObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isConf = (v) => isNum(v) && v >= 0 && v <= 1;
const isSafeKey = (v, re) => typeof v === "string" && re.test(v) && !FORBIDDEN.has(v);
const isEntry = (v) => isObj(v) && isSafeKey(v.question, QUESTION_RE) && isObj(v.jev);
const round4 = (v) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10_000) / 10_000);
const rate = (n, d) => (d > 0 ? round4(n / d) : null);
const nonEmpty = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const verdictMatches = (a, b) => (isNum(a) && isNum(b) ? Math.abs(a - b) <= SCORE_TOL : a === b);

function percentile(values, ratio) {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
	return Math.round(sorted[i] * 100) / 100;
}

function deriveRerankOutcome(entry, out) {
	if (!Array.isArray(out.citedCandidates)) return undefined;
	const parsed = Object.create(null);
	for (const line of typeof entry.input?.candidates === "string" ? entry.input.candidates.split("\n") : []) {
		const m = /^(c\d+)\[([^\]]+)\]:/.exec(line.trim());
		if (m?.[1] && m[2]) parsed[m[1]] = m[2].trim();
	}
	const slots = isObj(out.candidateSlots) ? out.candidateSlots : {};
	const keys = [...new Set([...Object.keys(slots), ...Object.keys(parsed)])].filter(
		(k) => /^c\d+$/u.test(k) && Number(k.slice(1)) < MAX_RERANK,
	);
	if (keys.length === 0) return undefined;
	const cited = new Set(out.citedCandidates.flatMap((c) => (nonEmpty(c) ? [c.trim().toLowerCase()] : [])));
	const hit = (k) => [slots[k], parsed[k]].some((a) => nonEmpty(a) && cited.has(a.trim().toLowerCase()));
	return Object.fromEntries(keys.map((k) => [k, hit(k)]));
}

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
	if (entry.question === "recall-rerank.v1") return deriveRerankOutcome(entry, out);
	const action = out.userAction;
	if (!action) return undefined;
	if (entry.question === "memory-write-gate.v1") {
		const [wm, wv] = [entry.jev?.verdicts?.worthMemory?.[0], entry.jev?.verdicts?.worthVault?.[0]];
		const hasPos = wm === true || wv === true;
		const no = { worthMemory: false, worthVault: false };
		const pos = { worthMemory: wm === true, worthVault: wv === true };
		const modelBool = entry.jev?.source === "model" && typeof wm === "boolean" && typeof wv === "boolean";
		if ((action === "accepted" || action === "edited") && hasPos) return pos;
		if (action === "accepted" && modelBool) return no;
		if ((action === "rejected" && hasPos) || action === "dismissed" || action === "ignored") return no;
	}
	if (entry.question === "bot-dispatch.v1") {
		const [rawRoute, target] = [nonEmpty(entry.jev?.verdicts?.route?.[0]), nonEmpty(out.targetRoute)];
		if (action === "accepted" && rawRoute) return { route: rawRoute };
		if (action === "overridden" && target) return { route: target };
		if (action === "rejected") return rawRoute === "none" ? undefined : { route: "none" };
		if (action === "dismissed" || action === "ignored") return { route: "none" };
	}
	return undefined;
}

export function deriveExpected(entry) {
	const fromOutcome = deriveOutcomeExpected(entry);
	if (fromOutcome) return { expected: fromOutcome, labelSource: "outcome" };
	const t = entry.teacher?.expected;
	return isObj(t) && Object.keys(t).length > 0 ? { expected: t, labelSource: "teacher" } : undefined;
}

export function extractMinConfidence(entry) {
	if (isConf(entry.rawMinConfidence)) return entry.rawMinConfidence;
	const raw = isObj(entry.rawConfidences) ? Object.values(entry.rawConfidences).filter(isConf) : [];
	if (raw.length > 0) return Math.min(...raw);
	if (!isObj(entry.jev?.verdicts)) return null;
	const vals = Object.values(entry.jev.verdicts).flatMap((v) =>
		Array.isArray(v) && isConf(v[1]) ? [v[1]] : [],
	);
	return vals.length > 0 ? Math.min(...vals) : null;
}

function normalizeDomains(entry) {
	const raw = Array.isArray(entry.domain)
		? entry.domain
		: typeof entry.domain === "string"
			? [entry.domain]
			: [];
	const domains = [...new Set(raw.map(nonEmpty).filter((d) => isSafeKey(d, DOMAIN_RE)))].slice(0, 16);
	if (domains.length > 0) return domains;
	const route = nonEmpty(entry.jev?.verdicts?.route?.[0]);
	return entry.question === "bot-dispatch.v1" && isSafeKey(route, ROUTE_RE) ? [route] : ["unassigned"];
}

function isCorrectPrediction(entry, expected) {
	const v = isObj(entry.jev?.verdicts) ? entry.jev.verdicts : {};
	return Object.entries(expected).every(
		([k, e]) => Object.hasOwn(v, k) && Array.isArray(v[k]) && verdictMatches(e, v[k][0]),
	);
}

function recommendThreshold(records, defaultThreshold) {
	const scored = records.filter((r) => r.labeled && r.minConfidence !== null);
	const mk = (t, reason, p, c) => ({
		threshold: t,
		reason,
		labeledSamples: scored.length,
		expectedPrecision: round4(p),
		expectedCoverage: round4(c),
	});
	if (scored.length < MIN_LABELS) return mk(defaultThreshold, "insufficient-labels", null, null);
	const evalAt = (threshold) => {
		const kept = scored.filter((r) => r.minConfidence >= threshold);
		const p = kept.length > 0 ? kept.filter((r) => r.rawCorrect).length / kept.length : null;
		return { threshold, coverage: kept.length / scored.length, precision: p };
	};
	let best = null;
	for (const threshold of GRID) {
		const m = evalAt(threshold);
		const p = m.precision ?? 0;
		const score = (p >= 0.85 ? 1 : 0) + p * 0.8 + m.coverage * 0.2;
		if (!best || score > best.score || (score === best.score && threshold > best.threshold))
			best = { ...m, score };
	}
	const lowPrec = (best.precision ?? 0) < 0.5;
	const chosen = lowPrec ? evalAt(Math.max(defaultThreshold, 0.8)) : best;
	return mk(
		chosen.threshold,
		lowPrec ? "low-precision-guard" : "calibrated",
		chosen.precision,
		chosen.coverage,
	);
}

function summarizeBucket(records, defaultThreshold) {
	const total = records.length;
	const modelCount = records.filter((r) => r.source === "model").length;
	const labeled = records.filter((r) => r.labeled);
	const correctModel = labeled.filter((r) => r.source === "model" && r.rawCorrect).length;
	const correctRaw = labeled.filter((r) => r.rawCorrect).length;
	const latencies = records.map((r) => r.latencyMs).filter((v) => isNum(v) && v >= 0);
	const [engines, errorKinds] = [new Map(), new Map()];
	for (const r of records) {
		engines.set(r.engine, (engines.get(r.engine) ?? 0) + 1);
		if (r.errorKind) errorKinds.set(r.errorKind, (errorKinds.get(r.errorKind) ?? 0) + 1);
	}
	return {
		total,
		labeled: labeled.length,
		modelCount,
		fallbackCount: total - modelCount,
		errorCount: records.filter((r) => Boolean(r.errorKind) || ERR_REASONS.has(r.reason)).length,
		accuracy: rate(correctModel, labeled.length),
		rawAccuracy: rate(correctRaw, labeled.length),
		coverage: rate(modelCount, total),
		abstainRate: rate(total - modelCount, total),
		p50LatencyMs: percentile(latencies, 0.5),
		p95LatencyMs: percentile(latencies, 0.95),
		engines: Object.fromEntries(engines),
		errorKinds: Object.fromEntries(errorKinds),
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
			if (isEntry(p) && (p.v === 1 || p.v === 2)) entries.push(p);
		} catch {
			// Skip corrupt JSONL line.
		}
	}
	return entries;
}

export async function loadCorpusEntries(corpusPath) {
	const resolved = resolve(corpusPath);
	const files = [];
	if ((await stat(resolved)).isDirectory()) {
		for (const name of (await readdir(resolved)).filter((n) => n.endsWith(".jsonl")).sort()) {
			const full = join(resolved, name);
			if ((await stat(full)).isFile()) files.push(full);
		}
	} else files.push(resolved);
	const entries = [];
	for (const file of files) entries.push(...parseCorpusText(await readFile(file, "utf8")));
	return { files: files.length, entries };
}

function summarizeMap(keys, map, getDefault) {
	const [buckets, rec] = [{}, {}];
	for (const k of keys) {
		buckets[k] = summarizeBucket(map.get(k) ?? [], getDefault(k));
		rec[k] = buckets[k].recommendedThreshold.threshold;
	}
	return [buckets, rec];
}

function toRecord(e) {
	const derived = deriveExpected(e);
	return {
		question: e.question,
		domains: normalizeDomains(e),
		source: e.jev.source === "model" ? "model" : "fallback",
		reason: typeof e.jev.reason === "string" ? e.jev.reason : null,
		engine: SAFE_ENGINES.has(e.jev.engine) ? e.jev.engine : "unknown",
		latencyMs: isNum(e.latencyMs) && e.latencyMs >= 0 ? e.latencyMs : null,
		errorKind: SAFE_ERRORS.has(e.errorKind) ? e.errorKind : null,
		minConfidence: extractMinConfidence(e),
		labeled: Boolean(derived),
		rawCorrect: derived ? isCorrectPrediction(e, derived.expected) : false,
	};
}

export function evaluateCorpusEntries(entries) {
	const records = entries.filter(isEntry).map(toRecord);
	const [qMap, dMap] = [new Map(), new Map()];
	const push = (map, k, r) => {
		const list = map.get(k);
		if (list) list.push(r);
		else map.set(k, [r]);
	};
	for (const r of records) {
		push(qMap, r.question, r);
		for (const d of r.domains) push(dMap, d, r);
	}
	const qKeys = [...new Set([...CORE_QUESTIONS, ...[...qMap.keys()].sort()])];
	const [byQuestion, recQ] = summarizeMap(qKeys, qMap, (q) => DEFAULT_T[q] ?? FALLBACK_T);
	const [byDomain, recD] = summarizeMap([...dMap.keys()].sort(), dMap, () => FALLBACK_T);
	return {
		schema: 1,
		kind: "decision-flywheel-eval",
		generatedAt: new Date().toISOString(),
		overall: summarizeBucket(records, FALLBACK_T),
		byQuestion,
		byDomain,
		recommendations: { byQuestion: recQ, byDomain: recD },
	};
}

export function compareWithBaseline(report, baseline, options = {}) {
	if (!isObj(baseline) || (!isObj(baseline.overall) && !isObj(baseline.byQuestion)))
		return { passed: false, failures: ["baseline: invalid or empty baseline report"] };
	const drop = options.maxAccuracyDrop ?? 0.02;
	const inc = options.maxAbstainIncrease ?? 0.05;
	const ratio = options.maxLatencyRatio ?? 1.5;
	const failures = [];
	const check = (l, c, b) => {
		if (!isObj(c) || !isObj(b)) return;
		if (isNum(c.accuracy) && isNum(b.accuracy) && b.accuracy - c.accuracy > drop + EPS)
			failures.push(`${l}: accuracy regressed (${c.accuracy} < ${b.accuracy})`);
		if (isNum(c.abstainRate) && isNum(b.abstainRate) && c.abstainRate - b.abstainRate > inc + EPS)
			failures.push(`${l}: abstainRate regressed (${c.abstainRate} > ${b.abstainRate})`);
		const [cl, bl] = [c.p95LatencyMs, b.p95LatencyMs];
		if (isNum(cl) && isNum(bl) && bl > 0 && cl > bl * ratio + EPS)
			failures.push(`${l}: p95LatencyMs regressed (${cl} > ${bl} * ${ratio})`);
	};
	check("overall", report?.overall, baseline.overall);
	const curQ = isObj(report?.byQuestion) ? report.byQuestion : {};
	const baseQ = isObj(baseline.byQuestion) ? baseline.byQuestion : {};
	for (const q of new Set([...CORE_QUESTIONS, ...Object.keys(curQ), ...Object.keys(baseQ)]))
		if (!FORBIDDEN.has(q)) check(q, curQ[q], baseQ[q]);
	return { passed: failures.length === 0, failures };
}

function parseArgs(argv) {
	const args = { corpus: null, baseline: null, out: null, quiet: false };
	const opts = { "--corpus": "corpus", "--baseline": "baseline", "--out": "out" };
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === "--quiet") args.quiet = true;
		else if (Object.hasOwn(opts, flag)) {
			const val = argv[++i];
			if (!val || val === "--quiet" || Object.hasOwn(opts, val)) throw new Error(`Missing value for ${flag}`);
			args[opts[flag]] = val;
		}
	}
	return args;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	if (!args.corpus) {
		console.error("Usage: decision-flywheel-eval.mjs --corpus <dir|file> [--baseline <json>] [--out <json>]");
		process.exit(2);
	}
	const { files, entries } = await loadCorpusEntries(args.corpus);
	const report = evaluateCorpusEntries(entries);
	report.corpusFiles = files;
	if (args.baseline) {
		const base = JSON.parse(await readFile(resolve(args.baseline), "utf8"));
		report.regression = compareWithBaseline(report, base);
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
