import { expect, it } from "vitest";
import { BUILTIN_HARNESS_EFFECTIVE } from "../custom-override/schema.ts";
import {
	evaluateHarnessPatchGate,
	evaluateSampleOffline,
	loadCoreRegressionBenchmark,
} from "./regression-gate.ts";

const NEW_SEURAT_CASE = {
	id: "new-bio-1",
	question: "bot-dispatch.v1" as const,
	input: { prompt: "请帮我用 seurat-v5-harmony 对这组数据做整合流程" },
	expected: { domain: "single-cell-omics", route: "analysis/differential-expression" },
};

it("loads 40 curated Layer 1 benchmark cases and passes all 40 deterministically offline", () => {
	const started = Date.now();
	const cases = loadCoreRegressionBenchmark();
	expect(cases).toHaveLength(40);
	const failures = cases.filter((c) => !evaluateSampleOffline(c, BUILTIN_HARNESS_EFFECTIVE));
	expect(failures.map((c) => c.id)).toEqual([]);
	expect(Date.now() - started).toBeLessThan(500);
});

it("blocks a candidate patch that causes even 1 Layer 1 regression", () => {
	const gate = evaluateHarnessPatchGate({
		baseGlobalOverride: {},
		scope: "global",
		patch: { domainAliases: { "single-cell-omics": ["继续", "seurat-v5-harmony"] } },
		newFailureCases: [NEW_SEURAT_CASE],
	});
	expect(gate.status).toBe("blocked");
	expect(gate.regressions).toBeGreaterThanOrEqual(1);
	expect(gate.regressedCaseIds).toContain("short-01");
});

it("passes a 0-regression patch with newFixes >= 1", () => {
	const gate = evaluateHarnessPatchGate({
		baseGlobalOverride: {},
		scope: "global",
		patch: { domainAliases: { "single-cell-omics": ["seurat-v5-harmony"] } },
		newFailureCases: [NEW_SEURAT_CASE],
	});
	expect(gate.status).toBe("passed");
	expect(gate.regressions).toBe(0);
	expect(gate.newFixes).toBe(1);
	expect(gate.fixedCaseIds).toEqual(["new-bio-1"]);
	expect(gate.durationMs).toBeLessThan(500);
});

it("fails closed with pending-laya-eval when requiresLayaEval is true and Laya is offline", () => {
	const gate = evaluateHarnessPatchGate({
		baseGlobalOverride: {},
		scope: "global",
		patch: { domainAliases: { "single-cell-omics": ["seurat-v5-harmony"] } },
		requiresLayaEval: true,
		layaOnline: false,
	});
	expect(gate.status).toBe("pending-laya-eval");
	expect(gate.layaOnline).toBe(false);
	expect(gate.requiresLayaEval).toBe(true);
});

it("blocks patches that exceed the 800-char promptFragments delta budget or fix 0 cases", () => {
	const tooBig = evaluateHarnessPatchGate({
		baseGlobalOverride: {},
		scope: "global",
		patch: {
			promptFragments: [{ id: "rsi-big", title: "Big", content: "a".repeat(850), enabled: true }],
		},
		newFailureCases: [],
	});
	expect(tooBig.status).toBe("blocked");
	expect(tooBig.promptCharDelta).toBeGreaterThan(800);
	expect(tooBig.reasons.some((r) => r.includes("Prompt budget exceeded"))).toBe(true);
	expect(tooBig.reasons.some((r) => r.includes("fixed 0"))).toBe(true);
});

it("protects Layer 2 user regression cases against regression", () => {
	const gate = evaluateHarnessPatchGate({
		baseGlobalOverride: {},
		scope: "global",
		patch: { domainAliases: { "single-cell-omics": ["日常问候词", "seurat-v5-harmony"] } },
		layer2Cases: [
			{
				id: "l2-short-custom",
				question: "bot-dispatch.v1",
				input: { prompt: "日常问候词" },
				expected: { route: "none", autoUnlock: false },
			},
		],
		newFailureCases: [NEW_SEURAT_CASE],
	});
	expect(gate.status).toBe("blocked");
	expect(gate.regressedCaseIds).toContain("l2-short-custom");
});

it("fails closed on empty/disabled Layer 1, malformed samples, missing expected fields, and invalid types", () => {
	expect(
		evaluateSampleOffline(
			{ id: "empty-exp", question: "bot-dispatch.v1", input: { prompt: "继续" }, expected: {} },
			BUILTIN_HARNESS_EFFECTIVE,
		),
	).toBe(false);
	expect(
		evaluateSampleOffline(
			{
				id: "bad-type",
				question: "recall-gate.v1",
				input: { prompt: "继续" },
				expected: { needRecall: "false" },
			},
			BUILTIN_HARNESS_EFFECTIVE,
		),
	).toBe(false);
	expect(
		evaluateSampleOffline(
			{
				id: "bad-mem",
				question: "memory-write-gate.v1",
				input: { text: "记住：默认用 GRCh38" },
				expected: { shouldWrite: Number.NaN },
			},
			BUILTIN_HARNESS_EFFECTIVE,
		),
	).toBe(false);
	expect(evaluateSampleOffline(null as never, BUILTIN_HARNESS_EFFECTIVE)).toBe(false);

	const emptyL1 = evaluateHarnessPatchGate({
		baseGlobalOverride: {},
		scope: "global",
		patch: { domainAliases: { "single-cell-omics": ["seurat-v5-harmony"] } },
		layer1Cases: [],
		newFailureCases: [NEW_SEURAT_CASE],
	});
	expect(emptyL1.status).toBe("blocked");
	expect(emptyL1.reasons.some((r) => r.includes("Layer 1 benchmark is empty"))).toBe(true);

	const badScope = evaluateHarnessPatchGate({
		baseGlobalOverride: {},
		scope: "admin" as never,
		patch: {},
	});
	expect(badScope.status).toBe("blocked");

	const nonArrayCases = evaluateHarnessPatchGate({
		baseGlobalOverride: {},
		scope: "global",
		patch: {},
		layer2Cases: "not-an-array" as never,
	});
	expect(nonArrayCases.status).toBe("blocked");

	const badInput = evaluateHarnessPatchGate(null as never);
	expect(badInput.status).toBe("blocked");

	// Layer 1 + Layer 2 ID collision must not mask a Layer 1 regression
	const collision = evaluateHarnessPatchGate({
		baseGlobalOverride: {},
		scope: "global",
		patch: { domainAliases: { "single-cell-omics": ["继续", "seurat-v5-harmony"] } },
		layer2Cases: [
			{
				id: "short-01",
				question: "bot-dispatch.v1",
				input: { prompt: "谢谢" },
				expected: { route: "none", autoUnlock: false },
			},
		],
		newFailureCases: [NEW_SEURAT_CASE],
	});
	expect(collision.status).toBe("blocked");
	expect(collision.regressions).toBeGreaterThanOrEqual(1);
	expect(collision.regressedCaseIds).toContain("short-01");
});

it("fails closed when benchmark arrays contain missing/mistyped expected assertions or corrupt entries (Carbon R1 #2)", () => {
	const emptyExpected = evaluateHarnessPatchGate({
		baseGlobalOverride: {},
		scope: "global",
		patch: { domainAliases: { "single-cell-omics": ["继续", "seurat-v5-harmony"] } },
		layer1Cases: [{ id: "short-01", question: "bot-dispatch.v1", input: { prompt: "继续" }, expected: {} }],
		newFailureCases: [NEW_SEURAT_CASE],
	});
	expect(emptyExpected.status).toBe("blocked");

	const mistypedExpected = evaluateHarnessPatchGate({
		baseGlobalOverride: {},
		scope: "global",
		patch: { domainAliases: { "single-cell-omics": ["继续", "seurat-v5-harmony"] } },
		layer2Cases: [
			"corrupt-entry" as never,
			{ id: "l2-bad", question: "bot-dispatch.v1", input: { prompt: "继续" }, expected: { route: 123 } },
		],
		newFailureCases: [NEW_SEURAT_CASE],
	});
	expect(mistypedExpected.status).toBe("blocked");
});
