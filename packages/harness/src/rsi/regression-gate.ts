import { readFileSync } from "node:fs";
import type {
	HarnessEffective,
	HarnessOverridePayload,
	HarnessScope,
	RsiCalibrationSample,
	RsiRegressionGateResult,
} from "@gyoungwe/drone-contracts";
import { enforceInvariants, mergeOverridePatch } from "../custom-override/merge.ts";
import { MAX_ALIASES_PER_DOMAIN, validateOverridePayload } from "../custom-override/schema.ts";
import { evaluateSampleOffline, isPlainRecord, isValidCalibrationSample } from "./regression-sample.ts";

export { evaluateSampleOffline, isValidCalibrationSample } from "./regression-sample.ts";

export const MAX_PROMPT_CHAR_DELTA = 800;
export const MAX_DOMAIN_ALIASES_PER_DOMAIN = MAX_ALIASES_PER_DOMAIN;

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

function parseValidatedCaseList(
	raw: unknown,
	label: string,
	maxItems?: number,
): { ok: true; cases: RsiCalibrationSample[] } | { ok: false; reason: string } {
	if (!Array.isArray(raw)) return { ok: false, reason: `Invalid ${label}: expected array` };
	const out: RsiCalibrationSample[] = [];
	for (let i = 0; i < raw.length; i += 1) {
		const item = raw[i];
		if (!isPlainRecord(item)) {
			return { ok: false, reason: `Invalid ${label}[${i}]: expected plain object` };
		}
		if (item.disabled === true) continue;
		if (!isValidCalibrationSample(item)) {
			return { ok: false, reason: `Invalid ${label}[${i}]: malformed sample or expected assertions` };
		}
		out.push(item);
	}
	return { ok: true, cases: maxItems !== undefined ? out.slice(0, maxItems) : out };
}

function validateCaseArrays(input: EvaluateHarnessPatchGateInput):
	| {
			ok: true;
			layer1: RsiCalibrationSample[];
			layer2: RsiCalibrationSample[];
			newCases: RsiCalibrationSample[];
	  }
	| { ok: false; reason: string } {
	const l1 = parseValidatedCaseList(
		input.layer1Cases === undefined ? loadCoreRegressionBenchmark() : input.layer1Cases,
		"layer1Cases",
	);
	if (!l1.ok) return l1;
	if (l1.cases.length === 0) {
		return { ok: false, reason: "Layer 1 benchmark is empty; 0-regression gate fails closed" };
	}
	const l2 = parseValidatedCaseList(input.layer2Cases ?? [], "layer2Cases", 200);
	if (!l2.ok) return l2;
	const nc = parseValidatedCaseList(input.newFailureCases ?? [], "newFailureCases");
	if (!nc.ok) return nc;
	return { ok: true, layer1: l1.cases, layer2: l2.cases, newCases: nc.cases };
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
