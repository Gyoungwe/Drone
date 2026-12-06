import { EVOLUTION_CASES, STATISTICS_QC_CASES } from "./cases-evo-stats.ts";
import { LITERATURE_CASES } from "./cases-literature.ts";
import { TRANSCRIPTOMICS_CASES } from "./cases-omics.ts";
import { PUBLIC_DATA_CASES } from "./cases-public-data.ts";
import type { BioEvalCase, BioEvalSuiteName } from "./types.ts";

export { runClosedLoopVerification } from "./closed-loop.ts";
export {
	detectBioSafetyRefusal,
	estimateTokens,
	gradeBioEvalResponse,
	measureFirstTurnPromptBudget,
	type SummarizeOptions,
	summarizeBioEvalResults,
} from "./grader.ts";
export type {
	BioEvalCase,
	BioEvalCategory,
	BioEvalCategorySummary,
	BioEvalGradeResult,
	BioEvalGraderSpec,
	BioEvalItemRun,
	BioEvalNumericCheck,
	BioEvalRunReport,
	BioEvalSuiteName,
	BioEvalSummary,
	ClosedLoopEvidence,
	FirstTurnPromptMetrics,
} from "./types.ts";

/** Full 40-question Drone Bio-Eval regression suite (Layer 7). */
export const BIO_EVAL_CASES: readonly BioEvalCase[] = [
	...LITERATURE_CASES,
	...PUBLIC_DATA_CASES,
	...TRANSCRIPTOMICS_CASES,
	...EVOLUTION_CASES,
	...STATISTICS_QC_CASES,
];

/** Select either the 18-case Phase 1 smoke suite or the full 40-case regression suite. */
export function getBioEvalSuite(suite: BioEvalSuiteName): readonly BioEvalCase[] {
	if (suite === "smoke18") return BIO_EVAL_CASES.filter((item) => item.smoke18);
	return BIO_EVAL_CASES;
}
