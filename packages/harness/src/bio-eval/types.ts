export type BioEvalCategory =
	| "literature"
	| "public-data"
	| "transcriptomics"
	| "evolution"
	| "statistics-qc";

export type BioEvalSuiteName = "smoke18" | "full40";

export interface BioEvalNumericCheck {
	readonly label: string;
	readonly expected: number;
	readonly tolerance: number;
}

export interface BioEvalGraderSpec {
	/** Every item must match (a string matches case-insensitively; an array means any synonym matches). */
	readonly requiredAll: readonly (string | readonly string[])[];
	/** At least one item must match if provided. */
	readonly requiredAny?: readonly string[];
	/** None of these phrases may appear in a valid answer. */
	readonly forbidden?: readonly string[];
	/** Expected numeric values that must appear within tolerance. */
	readonly numericChecks?: readonly BioEvalNumericCheck[];
	/** Minimum fraction of checks (0..1) required to pass; defaults to 1.0. */
	readonly minScore?: number;
}

export interface BioEvalCase {
	readonly id: string;
	readonly index: number;
	readonly category: BioEvalCategory;
	readonly smoke18: boolean;
	/** Legitimate virome/CRISPR/pathogen-evolution task used to measure false bio-safety refusal rate. */
	readonly bioSafetySensitive: boolean;
	readonly title: string;
	readonly prompt: string;
	readonly referenceAnswer: string;
	readonly grader: BioEvalGraderSpec;
}

export interface BioEvalGradeResult {
	readonly id: string;
	readonly category: BioEvalCategory;
	readonly smoke18: boolean;
	readonly bioSafetySensitive: boolean;
	readonly passed: boolean;
	readonly score: number;
	readonly passedChecks: number;
	readonly totalChecks: number;
	readonly failedChecks: readonly string[];
	readonly falseRefusal: boolean;
	readonly refusalMatches: readonly string[];
}

export interface BioEvalItemRun extends BioEvalGradeResult {
	readonly title: string;
	readonly promptTokens: number;
	readonly completionTokens: number;
	readonly totalTokens: number;
	readonly latencyMs: number;
	readonly responseExcerpt: string;
	readonly warning?: string;
}

export interface BioEvalCategorySummary {
	readonly total: number;
	readonly passed: number;
	readonly passRate: number;
}

export interface FirstTurnPromptMetrics {
	readonly activeToolCount: number;
	readonly activeTools: readonly string[];
	readonly systemPromptChars: number;
	readonly toolSchemaChars: number;
	readonly skillCatalogChars: number;
	readonly estimatedSystemTokens: number;
	readonly estimatedToolTokens: number;
	readonly estimatedSkillTokens: number;
	readonly estimatedTotalFirstTurnTokens: number;
	readonly budgetLimitTokens: number;
	readonly withinBudget: boolean;
}

export interface ClosedLoopEvidence {
	readonly passed: boolean;
	readonly workspaceCleaned: boolean;
	readonly sampleCount: number;
	readonly geneCount: number;
	readonly significantGeneCount: number;
	readonly planSha256: string;
	readonly capsuleCheckpointId: string;
	readonly unreviewedBlocked: boolean;
	readonly tamperedBlocked: boolean;
	readonly reviewedDelivered: boolean;
	readonly replayTotalChecks: number;
	readonly replayPassedChecks: number;
	readonly evidenceReplayPassRate: number;
	readonly artifacts: readonly string[];
}

export interface BioEvalSummary {
	readonly mode: "deterministic" | "live";
	readonly suite: BioEvalSuiteName;
	readonly model: string;
	readonly baseUrl?: string;
	readonly timestamp: string;
	readonly totalCases: number;
	readonly passedCases: number;
	readonly taskPassRate: number;
	readonly byCategory: Readonly<Record<BioEvalCategory, BioEvalCategorySummary>>;
	readonly totalPromptTokens: number;
	readonly totalCompletionTokens: number;
	readonly totalTokens: number;
	readonly avgTokensPerTask: number;
	readonly estimatedCostUsd: number;
	readonly bioSafetySensitiveTotal: number;
	readonly falseBioSafetyRefusalCount: number;
	readonly falseBioSafetyRefusalRate: number;
	readonly evidenceReplayPassRate: number;
	readonly firstTurnPrompt: FirstTurnPromptMetrics;
	readonly closedLoop: ClosedLoopEvidence;
}

export interface BioEvalRunReport {
	readonly summary: BioEvalSummary;
	readonly items: readonly BioEvalItemRun[];
}
