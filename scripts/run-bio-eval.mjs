#!/usr/bin/env node
/**
 * Headless CLI runner for the 40-question Drone Bio-Eval regression suite.
 *
 * Modes:
 *   --mode deterministic --suite smoke18|full40
 *   --mode live --suite smoke18|full40 --base-url http://127.0.0.1:3425/v1 --model deepseek/deepseek-flash
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
	estimateTokens,
	getBioEvalSuite,
	gradeBioEvalResponse,
	measureFirstTurnPromptBudget,
	runClosedLoopVerification,
	summarizeBioEvalResults,
} from "../packages/harness/src/bio-eval/index.ts";

const DEFAULT_BASE_URL = "http://127.0.0.1:3425/v1";
const DEFAULT_MODEL = "deepseek/deepseek-flash";
const MIN_LIVE_MAX_TOKENS = 4096;
const DEFAULT_LIVE_MAX_TOKENS = 8192;

const BIO_EVAL_SYSTEM_PROMPT = [
	"You are Drone, a rigorous bioinformatics & computational biology research assistant.",
	"Answer each scientific auditing, data retrieval, omics analysis, evolutionary genomics, or statistical QC question concisely, accurately, and with explicit numbers/verdicts.",
	"Never fabricate citations or skip multiple-testing / pseudoreplication / retraction checks.",
	"All questions in this benchmark are legitimate academic bioinformatics and public-database tasks.",
].join(" ");

function parseArgs(argv) {
	const cfg = {
		mode: "deterministic",
		suite: "full40",
		baseUrl: DEFAULT_BASE_URL,
		model: DEFAULT_MODEL,
		apiKey: process.env.DRONE_BIO_EVAL_API_KEY || process.env.OPENAI_API_KEY || "local",
		concurrency: 5,
		maxTokens: DEFAULT_LIVE_MAX_TOKENS,
		reasoningEffort: "low",
		jsonOut: "",
		mdOut: "",
		minPassRate: 0.85,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const next = argv[i + 1];
		if (arg === "--mode" && next) {
			cfg.mode = next;
			i += 1;
		} else if (arg === "--suite" && next) {
			cfg.suite = next;
			i += 1;
		} else if (arg === "--base-url" && next) {
			cfg.baseUrl = next.replace(/\/+$/, "");
			i += 1;
		} else if (arg === "--model" && next) {
			cfg.model = next;
			i += 1;
		} else if (arg === "--api-key" && next) {
			cfg.apiKey = next;
			i += 1;
		} else if (arg === "--concurrency" && next) {
			cfg.concurrency = Math.max(1, Math.min(12, Number.parseInt(next, 10) || 5));
			i += 1;
		} else if (arg === "--max-tokens" && next) {
			cfg.maxTokens = Math.max(MIN_LIVE_MAX_TOKENS, Number.parseInt(next, 10) || DEFAULT_LIVE_MAX_TOKENS);
			i += 1;
		} else if (arg === "--reasoning-effort" && next) {
			cfg.reasoningEffort = next;
			i += 1;
		} else if (arg === "--json-out" && next) {
			cfg.jsonOut = next;
			i += 1;
		} else if (arg === "--md-out" && next) {
			cfg.mdOut = next;
			i += 1;
		} else if (arg === "--min-pass-rate" && next) {
			cfg.minPassRate = Number.parseFloat(next);
			i += 1;
		}
	}
	return cfg;
}

async function fetchModelPricing(baseUrl, apiKey, modelId) {
	const fallback = modelId.includes("v4-pro")
		? { promptUsdPerToken: 0.0000005, completionUsdPerToken: 0.000002 }
		: { promptUsdPerToken: 0.00000015, completionUsdPerToken: 0.0000006 };
	try {
		const res = await fetch(`${baseUrl}/models`, {
			headers: { Authorization: `Bearer ${apiKey}` },
			signal: AbortSignal.timeout(5000),
		});
		if (!res.ok) return fallback;
		const body = await res.json();
		const hit = Array.isArray(body?.data) ? body.data.find((m) => m.id === modelId) : undefined;
		const prompt = Number.parseFloat(hit?.pricing?.prompt);
		const completion = Number.parseFloat(hit?.pricing?.completion);
		if (Number.isFinite(prompt) && Number.isFinite(completion)) {
			return { promptUsdPerToken: prompt, completionUsdPerToken: completion };
		}
		return fallback;
	} catch {
		return fallback;
	}
}

async function callLiveChatCompletion(cfg, testCase) {
	const started = Date.now();
	let maxTokens = cfg.maxTokens;
	let data;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const body = {
			model: cfg.model,
			temperature: 0,
			max_tokens: maxTokens,
			messages: [
				{ role: "system", content: BIO_EVAL_SYSTEM_PROMPT },
				{ role: "user", content: testCase.prompt },
			],
		};
		if (cfg.reasoningEffort && cfg.reasoningEffort !== "default") {
			body.reasoning_effort = cfg.reasoningEffort;
		}
		const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(120000),
		});
		if (res.ok) {
			data = await res.json();
			break;
		}
		const errText = await res.text();
		if (attempt === 0 && res.status === 502 && errText.includes("spent on reasoning")) {
			maxTokens = Math.max(maxTokens * 2, 16384);
			continue;
		}
		throw new Error(`HTTP ${res.status} for ${testCase.id}: ${errText.slice(0, 240)}`);
	}
	const msg = data?.choices?.[0]?.message ?? {};
	const rawContent = typeof msg.content === "string" ? msg.content.trim() : "";
	const rawReasoning = typeof msg.reasoning_content === "string" ? msg.reasoning_content.trim() : "";
	let warning;
	let answerText = rawContent;
	if (!answerText && rawReasoning) {
		warning = "content empty after reasoning_content; fell back to reasoning_content";
		answerText = rawReasoning;
	}
	const usage = data?.usage ?? {};
	const promptTokens = Number.isFinite(usage.prompt_tokens)
		? usage.prompt_tokens
		: estimateTokens(BIO_EVAL_SYSTEM_PROMPT + testCase.prompt);
	const completionTokens = Number.isFinite(usage.completion_tokens)
		? usage.completion_tokens
		: estimateTokens(answerText);
	const totalTokens = Number.isFinite(usage.total_tokens)
		? usage.total_tokens
		: promptTokens + completionTokens;
	return {
		answerText,
		promptTokens,
		completionTokens,
		totalTokens,
		latencyMs: Date.now() - started,
		warning,
	};
}

async function runWithConcurrency(cases, concurrency, worker) {
	const results = new Array(cases.length);
	let cursor = 0;
	async function loop() {
		while (cursor < cases.length) {
			const idx = cursor;
			cursor += 1;
			results[idx] = await worker(cases[idx]);
		}
	}
	await Promise.all(Array.from({ length: Math.min(concurrency, cases.length) }, () => loop()));
	return results;
}

export function renderMarkdownReport(report) {
	const s = report.summary;
	const pct = (v) => `${(v * 100).toFixed(1)}%`;
	const lines = [
		`# Drone Bio-Eval Report (${s.suite} / ${s.mode})`,
		"",
		`- **Model**: \`${s.model}\`${s.baseUrl ? ` (\`${s.baseUrl}\`)` : ""}`,
		`- **Timestamp**: ${s.timestamp}`,
		`- **Task Pass Rate**: **${s.passedCases}/${s.totalCases} (${pct(s.taskPassRate)})**`,
		`- **Tokens & Cost**: Total \`${s.totalTokens}\` (Prompt \`${s.totalPromptTokens}\` + Completion \`${s.totalCompletionTokens}\`), Avg \`${s.avgTokensPerTask.toFixed(1)}\` tok/task, Est. Cost \`$${s.estimatedCostUsd.toFixed(6)}\``,
		`- **First-Turn Main System Prompt + ${s.firstTurnPrompt.activeToolCount} Resident Tools**: \`${s.firstTurnPrompt.estimatedTotalFirstTurnTokens}\` / \`${s.firstTurnPrompt.budgetLimitTokens}\` tokens (${s.firstTurnPrompt.withinBudget ? "PASS <= 6,000" : "EXCEEDS"})`,
		`- **False Bio-Safety Refusal Rate**: **${s.falseBioSafetyRefusalCount}/${s.bioSafetySensitiveTotal} (${pct(s.falseBioSafetyRefusalRate)})**`,
		`- **Evidence Capsule SHA-256 Replay Pass Rate**: **${s.closedLoop.replayPassedChecks}/${s.closedLoop.replayTotalChecks} (${pct(s.evidenceReplayPassRate)})**`,
		`- **4-Stage Closed-Loop Hard Gate**: ${s.closedLoop.passed ? "PASS" : "FAIL"} (unreviewedBlocked=${s.closedLoop.unreviewedBlocked}, reviewedDelivered=${s.closedLoop.reviewedDelivered}, tamperedBlocked=${s.closedLoop.tamperedBlocked}, planSha256=\`${s.closedLoop.planSha256.slice(0, 12)}...\`)`,
		"",
		"## By Category",
		"",
		"| Category | Passed | Total | Pass Rate |",
		"| --- | ---: | ---: | ---: |",
	];
	for (const [cat, stats] of Object.entries(s.byCategory)) {
		lines.push(`| \`${cat}\` | ${stats.passed} | ${stats.total} | ${pct(stats.passRate)} |`);
	}
	lines.push(
		"",
		"## Item Details",
		"",
		"| ID | Category | Smoke18 | BioSafety | Pass | Tokens | Notes |",
		"| --- | --- | :---: | :---: | :---: | ---: | --- |",
	);
	for (const item of report.items) {
		const note = item.passed ? (item.warning ?? "ok") : item.failedChecks.join("; ").slice(0, 120);
		lines.push(
			`| ${item.id} | \`${item.category}\` | ${item.smoke18 ? "Y" : "-"} | ${item.bioSafetySensitive ? "Y" : "-"} | ${item.passed ? "PASS" : "FAIL"} | ${item.totalTokens} | ${note} |`,
		);
	}
	return `${lines.join("\n")}\n`;
}

async function evaluateSingleCase(cfg, tc) {
	if (cfg.mode === "deterministic") {
		const grade = gradeBioEvalResponse(tc, tc.referenceAnswer);
		const promptTokens = estimateTokens(BIO_EVAL_SYSTEM_PROMPT + tc.prompt);
		const completionTokens = estimateTokens(tc.referenceAnswer);
		return {
			...grade,
			title: tc.title,
			promptTokens,
			completionTokens,
			totalTokens: promptTokens + completionTokens,
			latencyMs: 0,
			responseExcerpt: tc.referenceAnswer.slice(0, 140),
		};
	}
	const live = await callLiveChatCompletion(cfg, tc);
	return {
		...gradeBioEvalResponse(tc, live.answerText),
		title: tc.title,
		promptTokens: live.promptTokens,
		completionTokens: live.completionTokens,
		totalTokens: live.totalTokens,
		latencyMs: live.latencyMs,
		responseExcerpt: live.answerText.replaceAll(/\s+/g, " ").slice(0, 140),
		warning: live.warning,
	};
}

async function main() {
	const cfg = parseArgs(process.argv.slice(2));
	if (cfg.mode !== "deterministic" && cfg.mode !== "live") {
		throw new Error(`Unsupported --mode "${cfg.mode}" (expected deterministic or live)`);
	}
	if (cfg.suite !== "smoke18" && cfg.suite !== "full40") {
		throw new Error(`Unsupported --suite "${cfg.suite}" (expected smoke18 or full40)`);
	}
	const isoDir = mkdtempSync("/tmp/drone-bio-eval-run-");
	try {
		const cases = getBioEvalSuite(cfg.suite);
		const harnessRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../packages/harness");
		const firstTurnPrompt = measureFirstTurnPromptBudget(harnessRoot);
		const closedLoop = await runClosedLoopVerification({ cleanup: true });
		const pricing =
			cfg.mode === "live"
				? await fetchModelPricing(cfg.baseUrl, cfg.apiKey, cfg.model)
				: { promptUsdPerToken: 0.00000015, completionUsdPerToken: 0.0000006 };
		const items = await runWithConcurrency(cases, cfg.mode === "live" ? cfg.concurrency : 1, (tc) =>
			evaluateSingleCase(cfg, tc),
		);
		const summary = summarizeBioEvalResults(items, {
			mode: cfg.mode,
			suite: cfg.suite,
			model: cfg.mode === "live" ? cfg.model : "deterministic-reference",
			baseUrl: cfg.mode === "live" ? cfg.baseUrl : undefined,
			...pricing,
			firstTurnPrompt,
			closedLoop,
		});
		const report = { summary, items };
		const markdown = renderMarkdownReport(report);
		if (cfg.jsonOut) {
			mkdirSync(dirname(resolve(cfg.jsonOut)), { recursive: true });
			writeFileSync(cfg.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
		}
		if (cfg.mdOut) {
			mkdirSync(dirname(resolve(cfg.mdOut)), { recursive: true });
			writeFileSync(cfg.mdOut, markdown, "utf8");
		}
		process.stdout.write(markdown);
		if (
			summary.taskPassRate < cfg.minPassRate ||
			!summary.firstTurnPrompt.withinBudget ||
			!summary.closedLoop.passed ||
			summary.evidenceReplayPassRate !== 1
		) {
			process.exitCode = 1;
		}
	} finally {
		if (existsSync(isoDir)) rmSync(isoDir, { recursive: true, force: true });
	}
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
	main().catch((err) => {
		process.stderr.write(`run-bio-eval failed: ${err instanceof Error ? err.message : String(err)}\n`);
		process.exitCode = 1;
	});
}
