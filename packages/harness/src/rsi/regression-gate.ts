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

function evalBotDispatchSample(sample: RsiCalibrationSample, effective: HarnessEffective): boolean {
	const prompt = typeof sample.input.prompt === "string" ? sample.input.prompt : "";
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
	if (typeof exp.explicitReview === "boolean" && exp.explicitReview !== explicitReview) return false;
	if (typeof exp.autoUnlock === "boolean" && exp.autoUnlock !== autoUnlock) return false;
	if (typeof exp.domain === "string" && !domains.includes(exp.domain)) return false;
	if (typeof exp.route === "string" && exp.route !== route) return false;
	return true;
}

function evalRecallGateSample(sample: RsiCalibrationSample, effective: HarnessEffective): boolean {
	const prompt = typeof sample.input.prompt === "string" ? sample.input.prompt : "";
	const hasVault = sample.input.hasVault === true;
	const gated = matchIntentGate(prompt);
	const shortNoCue = isShortDirectQuery(prompt) && !RECALL_NEED_RE.test(prompt);
	const rule = ruleHint(prompt, effective.domainAliases);
	const hitsKnowledge = Boolean(rule?.domains.includes("knowledge-base"));
	const needRecall =
		!shortNoCue &&
		!(gated && gated.category === "small_talk") &&
		(RECALL_NEED_RE.test(prompt) || (hasVault && hitsKnowledge));
	const expected = sample.expected.needRecall;
	return typeof expected === "boolean" ? needRecall === expected : true;
}

function evalMemoryWriteSample(sample: RsiCalibrationSample): boolean {
	const text = typeof sample.input.text === "string" ? sample.input.text : "";
	const trimmed = text.trim();
	const shouldWrite =
		trimmed.length >= 10 &&
		!isMetaConversation(trimmed) &&
		!MEMORY_WRITE_NEGATIVE_RE.test(trimmed) &&
		MEMORY_WRITE_POSITIVE_RE.test(trimmed);
	const expected = sample.expected.shouldWrite;
	return typeof expected === "boolean" ? shouldWrite === expected : true;
}

export function evaluateSampleOffline(sample: RsiCalibrationSample, effective: HarnessEffective): boolean {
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
	const basePass = new Set(suite.filter((c) => evaluateSampleOffline(c, baseEff)).map((c) => c.id));
	const candPass = new Set<string>();
	const regressedCaseIds: string[] = [];
	for (const item of suite) {
		if (evaluateSampleOffline(item, candEff)) candPass.add(item.id);
		else if (basePass.has(item.id)) regressedCaseIds.push(item.id);
	}
	const fixedCaseIds: string[] = [];
	let candNewPassed = 0;
	for (const item of newCases) {
		const bOk = evaluateSampleOffline(item, baseEff);
		const cOk = evaluateSampleOffline(item, candEff);
		if (cOk) candNewPassed += 1;
		if (!bOk && cOk) fixedCaseIds.push(item.id);
	}
	for (const item of layer2) {
		if (!basePass.has(item.id) && candPass.has(item.id)) fixedCaseIds.push(item.id);
	}
	return {
		baselinePassed: basePass.size,
		baselineTotal: suite.length,
		candidatePassed: candPass.size + candNewPassed,
		candidateTotal: suite.length + newCases.length,
		regressedCaseIds,
		fixedCaseIds,
	};
}

export function evaluateHarnessPatchGate(input: EvaluateHarnessPatchGateInput): RsiRegressionGateResult {
	const startedAt = Date.now();
	const requiresLayaEval = input.requiresLayaEval === true;
	const layaOnline = input.layaOnline === true;
	const baseGlobal = input.baseGlobalOverride ?? {};
	const baseProject = input.baseProjectOverride ?? {};

	let candidateGlobal = baseGlobal;
	let candidateProject = baseProject;
	try {
		validateOverridePayload(input.patch);
		if (input.scope === "project") {
			candidateProject = validateOverridePayload(mergeOverridePatch(baseProject, input.patch));
		} else {
			candidateGlobal = validateOverridePayload(mergeOverridePatch(baseGlobal, input.patch));
		}
	} catch (error) {
		return buildGateResult("blocked", startedAt, [error instanceof Error ? error.message : String(error)], {
			requiresLayaEval,
			layaOnline,
		});
	}

	const baseline = enforceInvariants(baseGlobal, baseProject);
	const candidate = enforceInvariants(candidateGlobal, candidateProject);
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

	const layer1 = (input.layer1Cases ?? loadCoreRegressionBenchmark()).filter((c) => !c.disabled);
	const layer2 = (input.layer2Cases ?? []).filter((c) => !c.disabled).slice(0, 200);
	const newCases = (input.newFailureCases ?? []).filter((c) => !c.disabled);
	const scored = scoreSuites(baseline.effective, candidate.effective, layer1, layer2, newCases);

	const reasons: string[] = [];
	if (scored.regressedCaseIds.length > 0) {
		reasons.push(`0-regression gate failed: ${scored.regressedCaseIds.length} case(s) regressed`);
	}
	if (scored.fixedCaseIds.length < 1) {
		reasons.push("Net-gain gate failed: candidate patch fixed 0 failing cases");
	}
	if (promptCharDelta > MAX_PROMPT_CHAR_DELTA) {
		reasons.push(`Prompt budget exceeded: +${promptCharDelta} chars (max ${MAX_PROMPT_CHAR_DELTA})`);
	}
	if (maxAliasesInDomain > MAX_DOMAIN_ALIASES_PER_DOMAIN) {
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
