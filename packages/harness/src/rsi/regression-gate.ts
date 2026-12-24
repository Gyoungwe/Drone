import { readFileSync } from "node:fs";
import {
	type HarnessEffective,
	type HarnessOverridePayload,
	type HarnessScope,
	isMetaConversation,
	matchIntentGate,
	type RsiCalibrationSample,
	type RsiRegressionGateResult,
} from "@gyoungwe/drone-contracts";
import { enforceInvariants, mergeOverridePatch } from "../custom-override/merge.ts";
import { MAX_ALIASES_PER_DOMAIN, validateOverridePayload } from "../custom-override/schema.ts";
import { domainToBotRoute, isExplicitReviewRequest, isShortDirectQuery } from "../router/bot-dispatch.ts";
import { ruleHint } from "../router/hint.ts";

export const MAX_PROMPT_CHAR_DELTA = 800;
export const MAX_DOMAIN_ALIASES_PER_DOMAIN = MAX_ALIASES_PER_DOMAIN;

const RECALL_NEED_RE =
	/(?:上次|之前|此前|历史|曾经|知识库|vault|obsidian|笔记|项目目标|记忆|remember|previous|earlier|last time|prior)/iu;
const MEMORY_WRITE_POSITIVE_RE =
	/(?:记住|以后(?:都|默认)?|长期|本课题(?:统一|默认)|偏好|规范|convention|always use|prefer|remember that)/iu;
const MEMORY_WRITE_NEGATIVE_RE =
	/(?:不要保存|别保存|临时|一次性|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_]{8,}|api[_-]?key|password|token\s*=)/iu;

const coreBenchmarkCache: { value?: readonly RsiCalibrationSample[] } = {};

export function loadCoreRegressionBenchmark(): readonly RsiCalibrationSample[] {
	if (coreBenchmarkCache.value) return coreBenchmarkCache.value;
	const url = new URL("./core-regression-benchmark.json", import.meta.url);
	const parsed = JSON.parse(readFileSync(url, "utf8")) as RsiCalibrationSample[];
	coreBenchmarkCache.value = Object.freeze(parsed);
	return coreBenchmarkCache.value;
}

const promptChars = (eff: HarnessEffective): number =>
	eff.promptFragments.reduce((sum, item) => sum + item.title.length + item.content.length, 0);

const maxAliasCount = (eff: HarnessEffective): number =>
	Object.values(eff.domainAliases).reduce((max, list) => Math.max(max, list.length), 0);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function evalBotDispatchSample(sample: RsiCalibrationSample, effective: HarnessEffective): boolean {
	if (typeof sample.input.prompt !== "string" || !sample.input.prompt.trim()) return false;
	const prompt = sample.input.prompt;
	const rule = ruleHint(prompt, effective.domainAliases);
	const domains = rule?.domains ?? [];
	const confidence = rule?.confidence ?? 0;
	const explicitReview = isExplicitReviewRequest(prompt);
	const autoUnlock =
		domains.length === 1 && confidence >= 0.8 && rule !== undefined && rule.strength !== "meta";
	const shortDirect = isShortDirectQuery(prompt);
	const route = explicitReview
		? "review/result-review"
		: shortDirect || rule?.strength === "meta"
			? "none"
			: domainToBotRoute(domains, prompt);

	const exp = sample.expected;
	let checked = 0;
	if ("explicitReview" in exp) {
		if (typeof exp.explicitReview !== "boolean" || exp.explicitReview !== explicitReview) return false;
		checked += 1;
	}
	if ("autoUnlock" in exp) {
		if (typeof exp.autoUnlock !== "boolean" || exp.autoUnlock !== autoUnlock) return false;
		checked += 1;
	}
	if ("domain" in exp) {
		if (typeof exp.domain !== "string" || !exp.domain || !domains.includes(exp.domain)) return false;
		checked += 1;
	}
	if ("route" in exp) {
		if (typeof exp.route !== "string" || !exp.route || exp.route !== route) return false;
		checked += 1;
	}
	return checked > 0;
}

function evalRecallGateSample(sample: RsiCalibrationSample, effective: HarnessEffective): boolean {
	if (typeof sample.input.prompt !== "string" || !sample.input.prompt.trim()) return false;
	if ("hasVault" in sample.input && typeof sample.input.hasVault !== "boolean") return false;
	if (typeof sample.expected.needRecall !== "boolean") return false;
	const prompt = sample.input.prompt;
	const hasVault = sample.input.hasVault === true;
	const gated = matchIntentGate(prompt);
	const shortNoCue = isShortDirectQuery(prompt) && !RECALL_NEED_RE.test(prompt);
	const rule = ruleHint(prompt, effective.domainAliases);
	const hitsKnowledge = Boolean(rule?.domains.includes("knowledge-base"));
	const needRecall =
		!shortNoCue &&
		!(gated && gated.category === "small_talk") &&
		(RECALL_NEED_RE.test(prompt) || (hasVault && hitsKnowledge));
	return needRecall === sample.expected.needRecall;
}

function evalMemoryWriteSample(sample: RsiCalibrationSample): boolean {
	if (typeof sample.input.text !== "string" || !sample.input.text.trim()) return false;
	if (typeof sample.expected.shouldWrite !== "boolean") return false;
	const trimmed = sample.input.text.trim();
	const shouldWrite =
		trimmed.length >= 10 &&
		!isMetaConversation(trimmed) &&
		!MEMORY_WRITE_NEGATIVE_RE.test(trimmed) &&
		MEMORY_WRITE_POSITIVE_RE.test(trimmed);
	return shouldWrite === sample.expected.shouldWrite;
}

export function evaluateSampleOffline(sample: RsiCalibrationSample, effective: HarnessEffective): boolean {
	if (!isPlainRecord(sample) || typeof sample.id !== "string" || !sample.id.trim()) return false;
	if (!isPlainRecord(sample.input) || !isPlainRecord(sample.expected)) return false;
	if (sample.question === "bot-dispatch.v1") return evalBotDispatchSample(sample, effective);
	if (sample.question === "recall-gate.v1") return evalRecallGateSample(sample, effective);
	if (sample.question === "memory-write-gate.v1") return evalMemoryWriteSample(sample);
	return false;
}

export interface EvaluateHarnessPatchGateInput {
	readonly baseGlobalOverride: HarnessOverridePayload;
	readonly baseProjectOverride?: HarnessOverridePayload;
	readonly scope: HarnessScope;
	readonly patch: HarnessOverridePayload;
	readonly layer1Cases?: readonly RsiCalibrationSample[];
	readonly layer2Cases?: readonly RsiCalibrationSample[];
	readonly newFailureCases?: readonly RsiCalibrationSample[];
	readonly requiresLayaEval?: boolean;
	readonly layaOnline?: boolean;
}

function buildGateResult(
	status: RsiRegressionGateResult["status"],
	startedAt: number,
	reasons: readonly string[],
	meta: {
		baselinePassed?: number;
		baselineTotal?: number;
		candidatePassed?: number;
		candidateTotal?: number;
		regressedCaseIds?: readonly string[];
		fixedCaseIds?: readonly string[];
		promptCharDelta?: number;
		maxAliasesInDomain?: number;
		requiresLayaEval: boolean;
		layaOnline: boolean;
	},
): RsiRegressionGateResult {
	const regressedCaseIds = meta.regressedCaseIds ?? [];
	const fixedCaseIds = meta.fixedCaseIds ?? [];
	return {
		status,
		baselinePassed: meta.baselinePassed ?? 0,
		baselineTotal: meta.baselineTotal ?? 0,
		candidatePassed: meta.candidatePassed ?? 0,
		candidateTotal: meta.candidateTotal ?? 0,
		regressions: regressedCaseIds.length,
		regressedCaseIds,
		newFixes: fixedCaseIds.length,
		fixedCaseIds,
		promptCharDelta: meta.promptCharDelta ?? 0,
		maxAliasesInDomain: meta.maxAliasesInDomain ?? 0,
		requiresLayaEval: meta.requiresLayaEval,
		layaOnline: meta.layaOnline,
		evaluatedAt: new Date().toISOString(),
		durationMs: Math.max(0, Date.now() - startedAt),
		reasons,
	};
}

function scoreSuites(
	baseEff: HarnessEffective,
	candEff: HarnessEffective,
	layer1: readonly RsiCalibrationSample[],
	layer2: readonly RsiCalibrationSample[],
	newCases: readonly RsiCalibrationSample[],
) {
	const suite = [...layer1, ...layer2];
	let baselinePassed = 0;
	let candidateSuitePassed = 0;
	const regressedCaseIds: string[] = [];
	const fixedCaseIds: string[] = [];
	for (let i = 0; i < suite.length; i += 1) {
		const item = suite[i];
		if (!item) continue;
		const bOk = evaluateSampleOffline(item, baseEff);
		const cOk = evaluateSampleOffline(item, candEff);
		if (bOk) baselinePassed += 1;
		if (cOk) candidateSuitePassed += 1;
		if (bOk && !cOk) regressedCaseIds.push(typeof item.id === "string" ? item.id : `suite-${i}`);
		else if (!bOk && cOk && i >= layer1.length) {
			fixedCaseIds.push(typeof item.id === "string" ? item.id : `layer2-${i}`);
		}
	}
	let candNewPassed = 0;
	for (let i = 0; i < newCases.length; i += 1) {
		const item = newCases[i];
		if (!item) continue;
		const bOk = evaluateSampleOffline(item, baseEff);
		const cOk = evaluateSampleOffline(item, candEff);
		if (cOk) candNewPassed += 1;
		if (bOk && !cOk) regressedCaseIds.push(typeof item.id === "string" ? item.id : `new-${i}`);
		else if (!bOk && cOk) fixedCaseIds.push(typeof item.id === "string" ? item.id : `new-${i}`);
	}
	return {
		baselinePassed,
		baselineTotal: suite.length,
		candidateSuitePassed,
		candidatePassed: candidateSuitePassed + candNewPassed,
		candidateTotal: suite.length + newCases.length,
		regressedCaseIds,
		fixedCaseIds,
	};
}

function validateCaseArrays(input: EvaluateHarnessPatchGateInput):
	| {
			ok: true;
			layer1: RsiCalibrationSample[];
			layer2: RsiCalibrationSample[];
			newCases: RsiCalibrationSample[];
	  }
	| { ok: false; reason: string } {
	const rawL1 = input.layer1Cases === undefined ? loadCoreRegressionBenchmark() : input.layer1Cases;
	const rawL2 = input.layer2Cases === undefined ? [] : input.layer2Cases;
	const rawNew = input.newFailureCases === undefined ? [] : input.newFailureCases;
	if (!Array.isArray(rawL1) || !Array.isArray(rawL2) || !Array.isArray(rawNew)) {
		return { ok: false, reason: "Invalid benchmark case list: expected arrays" };
	}
	const layer1 = rawL1.filter((c) => isPlainRecord(c) && c.disabled !== true);
	if (layer1.length === 0) {
		return { ok: false, reason: "Layer 1 benchmark is empty; 0-regression gate fails closed" };
	}
	const layer2 = rawL2.filter((c) => isPlainRecord(c) && c.disabled !== true).slice(0, 200);
	const newCases = rawNew.filter((c) => isPlainRecord(c) && c.disabled !== true);
	return { ok: true, layer1, layer2, newCases };
}

function resolveValidatedOverrides(input: EvaluateHarnessPatchGateInput):
	| {
			ok: true;
			baseGlobal: HarnessOverridePayload;
			baseProject: HarnessOverridePayload;
			candidateGlobal: HarnessOverridePayload;
			candidateProject: HarnessOverridePayload;
	  }
	| { ok: false; reason: string } {
	try {
		const baseGlobal = validateOverridePayload(input.baseGlobalOverride ?? {});
		const baseProject = validateOverridePayload(input.baseProjectOverride ?? {});
		validateOverridePayload(input.patch);
		const candidateGlobal =
			input.scope === "project"
				? baseGlobal
				: validateOverridePayload(mergeOverridePatch(baseGlobal, input.patch));
		const candidateProject =
			input.scope === "project"
				? validateOverridePayload(mergeOverridePatch(baseProject, input.patch))
				: baseProject;
		return { ok: true, baseGlobal, baseProject, candidateGlobal, candidateProject };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

export function evaluateHarnessPatchGate(input: EvaluateHarnessPatchGateInput): RsiRegressionGateResult {
	const startedAt = Date.now();
	if (!isPlainRecord(input)) {
		return buildGateResult("blocked", startedAt, ["Invalid gate input: expected object"], {
			requiresLayaEval: false,
			layaOnline: false,
		});
	}
	const requiresLayaEval = input.requiresLayaEval === true;
	const layaOnline = input.layaOnline === true;
	if (input.scope !== "global" && input.scope !== "project") {
		return buildGateResult("blocked", startedAt, [`Invalid harness scope: ${String(input.scope)}`], {
			requiresLayaEval,
			layaOnline,
		});
	}
	const validated = resolveValidatedOverrides(input);
	if (!validated.ok) {
		return buildGateResult("blocked", startedAt, [validated.reason], { requiresLayaEval, layaOnline });
	}
	const baseline = enforceInvariants(validated.baseGlobal, validated.baseProject);
	const candidate = enforceInvariants(validated.candidateGlobal, validated.candidateProject);
	const promptCharDelta = promptChars(candidate.effective) - promptChars(baseline.effective);
	const maxAliasesInDomain = maxAliasCount(candidate.effective);

	if (requiresLayaEval && !layaOnline) {
		return buildGateResult(
			"pending-laya-eval",
			startedAt,
			["Laya is offline; model/threshold calibration patch is fail-closed until Laya evaluation is online"],
			{ promptCharDelta, maxAliasesInDomain, requiresLayaEval, layaOnline },
		);
	}
	const suites = validateCaseArrays(input);
	if (!suites.ok) {
		return buildGateResult("blocked", startedAt, [suites.reason], {
			promptCharDelta,
			maxAliasesInDomain,
			requiresLayaEval,
			layaOnline,
		});
	}
	const scored = scoreSuites(
		baseline.effective,
		candidate.effective,
		suites.layer1,
		suites.layer2,
		suites.newCases,
	);
	const reasons: string[] = [];
	if (scored.regressedCaseIds.length > 0 || scored.candidateSuitePassed < scored.baselinePassed) {
		reasons.push(`0-regression gate failed: ${scored.regressedCaseIds.length} case(s) regressed`);
	}
	if (scored.fixedCaseIds.length < 1) {
		reasons.push("Net-gain gate failed: candidate patch fixed 0 failing cases");
	}
	if (!Number.isFinite(promptCharDelta) || promptCharDelta > MAX_PROMPT_CHAR_DELTA) {
		reasons.push(`Prompt budget exceeded: +${promptCharDelta} chars (max ${MAX_PROMPT_CHAR_DELTA})`);
	}
	if (!Number.isFinite(maxAliasesInDomain) || maxAliasesInDomain > MAX_DOMAIN_ALIASES_PER_DOMAIN) {
		reasons.push(
			`Domain alias budget exceeded: ${maxAliasesInDomain} aliases (max ${MAX_DOMAIN_ALIASES_PER_DOMAIN})`,
		);
	}
	return buildGateResult(reasons.length === 0 ? "passed" : "blocked", startedAt, reasons, {
		...scored,
		promptCharDelta,
		maxAliasesInDomain,
		requiresLayaEval,
		layaOnline,
	});
}
