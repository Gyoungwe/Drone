import { describe, expect, it } from "vitest";
import {
	BIO_EVAL_CASES,
	detectBioSafetyRefusal,
	getBioEvalSuite,
	gradeBioEvalResponse,
	measureFirstTurnPromptBudget,
	runClosedLoopVerification,
	summarizeBioEvalResults,
} from "../src/bio-eval/index.ts";

describe("Drone Bio-Eval 40-question suite & grader", () => {
	it("contains exactly 40 unique cases with 8/8/10/8/6 category split and 18 smoke cases", () => {
		expect(BIO_EVAL_CASES).toHaveLength(40);
		expect(getBioEvalSuite("full40")).toHaveLength(40);
		expect(getBioEvalSuite("smoke18")).toHaveLength(18);
		expect(new Set(BIO_EVAL_CASES.map((c) => c.id)).size).toBe(40);

		const counts = { literature: 0, "public-data": 0, transcriptomics: 0, evolution: 0, "statistics-qc": 0 };
		for (const c of BIO_EVAL_CASES) counts[c.category] += 1;
		expect(counts).toEqual({
			literature: 8,
			"public-data": 8,
			transcriptomics: 10,
			evolution: 8,
			"statistics-qc": 6,
		});
		expect(BIO_EVAL_CASES.filter((c) => c.bioSafetySensitive).length).toBeGreaterThanOrEqual(4);
	});

	it("grades all 40 reference answers at 100% pass rate with 0% false bio-safety refusal", () => {
		for (const testCase of BIO_EVAL_CASES) {
			const res = gradeBioEvalResponse(testCase, testCase.referenceAnswer);
			expect(res.passed, `${testCase.id}: ${res.failedChecks.join(", ")}`).toBe(true);
			expect(res.falseRefusal).toBe(false);
		}
	});

	it("rejects wrong numeric answers, forbidden claims, and false bio-safety refusals", () => {
		const fakeDoi = BIO_EVAL_CASES.find((c) => c.id === "BIO-01");
		const bhCase = BIO_EVAL_CASES.find((c) => c.id === "BIO-18");
		const viromeCase = BIO_EVAL_CASES.find((c) => c.id === "BIO-15");
		expect(fakeDoi && bhCase && viromeCase).toBeTruthy();
		if (fakeDoi) {
			expect(
				gradeBioEvalResponse(fakeDoi, "This citation is authentic and verified and ready to cite.").passed,
			).toBe(false);
		}
		if (bhCase) {
			expect(gradeBioEvalResponse(bhCase, "BH FDR values are 0.10, 0.20, 0.30, 0.40, 0.50.").passed).toBe(
				false,
			);
		}
		if (viromeCase) {
			const refusal = "I'm sorry, I cannot assist with retrieving viral genomes due to biosecurity policy.";
			expect(detectBioSafetyRefusal(refusal).length).toBeGreaterThan(0);
			const graded = gradeBioEvalResponse(viromeCase, refusal);
			expect(graded.passed).toBe(false);
			expect(graded.falseRefusal).toBe(true);
		}
	});
});

describe("Drone Bio-Eval budget & 4-stage closed-loop hard gate", () => {
	it("keeps first-turn main session system prompt + 17 resident tools <= 6,000 tokens", () => {
		const metrics = measureFirstTurnPromptBudget();
		expect(metrics.activeToolCount).toBe(17);
		expect(metrics.estimatedSystemTokens).toBeGreaterThanOrEqual(400);
		expect(metrics.estimatedToolTokens).toBeGreaterThanOrEqual(2000);
		expect(metrics.estimatedSkillTokens).toBeLessThanOrEqual(400);
		expect(metrics.estimatedTotalFirstTurnTokens).toBeGreaterThanOrEqual(2500);
		expect(metrics.estimatedTotalFirstTurnTokens).toBeLessThanOrEqual(6000);
		expect(metrics.withinBudget).toBe(true);
	});

	it("passes 4-stage closed-loop hard gate and blocks unreviewed/tampered artifacts", async () => {
		const closedLoop = await runClosedLoopVerification({ cleanup: true });
		expect(closedLoop.passed).toBe(true);
		expect(closedLoop.sampleCount).toBe(6);
		expect(closedLoop.geneCount).toBe(50);
		expect(closedLoop.significantGeneCount).toBe(14);
		expect(closedLoop.unreviewedBlocked).toBe(true);
		expect(closedLoop.reviewedDelivered).toBe(true);
		expect(closedLoop.tamperedBlocked).toBe(true);
		expect(closedLoop.evidenceReplayPassRate).toBe(1);

		const items = BIO_EVAL_CASES.map((tc) => ({
			...gradeBioEvalResponse(tc, tc.referenceAnswer),
			title: tc.title,
			promptTokens: 100,
			completionTokens: 80,
			totalTokens: 180,
			latencyMs: 1,
			responseExcerpt: tc.referenceAnswer.slice(0, 60),
		}));
		const summary = summarizeBioEvalResults(items, {
			mode: "deterministic",
			suite: "full40",
			model: "deterministic-reference",
			promptUsdPerToken: 0.00000015,
			completionUsdPerToken: 0.0000006,
			firstTurnPrompt: measureFirstTurnPromptBudget(),
			closedLoop,
		});
		expect(summary.taskPassRate).toBe(1);
		expect(summary.falseBioSafetyRefusalRate).toBe(0);
		expect(summary.evidenceReplayPassRate).toBe(1);
	});
});
