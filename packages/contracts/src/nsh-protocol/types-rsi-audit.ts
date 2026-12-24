import type { HarnessOverridePayload, HarnessScope } from "./types-harness-config.ts";

export type RsiProposalKind = "harness_patch" | "skill_draft" | "laya_regression";
export type RsiProposalStatus = "pending" | "applied" | "dismissed";
export type RsiAuditStatus = "completed" | "skipped" | "partial" | "failed";
export type RsiGateStatus = "passed" | "blocked" | "pending-laya-eval";

export interface RsiEvidencePointer {
	readonly sessionId: string;
	readonly turnIndex?: number;
	readonly toolName?: string;
	readonly errorSignature?: string;
	readonly snippet?: string;
}

export interface RsiCalibrationSample {
	readonly id: string;
	readonly question: "bot-dispatch.v1" | "recall-gate.v1" | "memory-write-gate.v1";
	readonly input: Readonly<Record<string, unknown>>;
	readonly expected: Readonly<Record<string, unknown>>;
	readonly sourceTraceRef?: string;
	readonly addedAt?: string;
	readonly sourceRunId?: string;
	readonly disabled?: boolean;
}

export interface RsiRegressionGateResult {
	readonly status: RsiGateStatus;
	readonly baselinePassed: number;
	readonly baselineTotal: number;
	readonly candidatePassed: number;
	readonly candidateTotal: number;
	readonly regressions: number;
	readonly regressedCaseIds: readonly string[];
	readonly newFixes: number;
	readonly fixedCaseIds: readonly string[];
	readonly promptCharDelta: number;
	readonly maxAliasesInDomain: number;
	readonly requiresLayaEval: boolean;
	readonly layaOnline: boolean;
	readonly evaluatedAt: string;
	readonly durationMs: number;
	readonly reasons: readonly string[];
}

export interface RsiBlockedCandidate {
	readonly id: string;
	readonly kind: RsiProposalKind;
	readonly title: string;
	readonly gateStatus: RsiGateStatus;
	readonly reasons: readonly string[];
	readonly regressedCaseIds: readonly string[];
}

export interface RsiHarnessPatchPayload {
	readonly scope: HarnessScope;
	readonly projectCwd?: string;
	readonly baseHash: string;
	readonly patch: HarnessOverridePayload;
	readonly unifiedDiff: string;
	readonly requiresLayaEval?: boolean;
}

export interface RsiSkillDraftPayload {
	readonly slug: string;
	readonly description: string;
	readonly content: string;
	readonly expectedSha256: string;
	readonly targetLayer?: "project" | "global";
	readonly projectCwd?: string;
	readonly staticChecksPassed: boolean;
	readonly capsuleSha256?: string;
	readonly replayVerified?: boolean;
	readonly reviewVerdict?: "pass" | "fail";
}

export interface RsiLayaRegressionPayload {
	readonly cases: readonly RsiCalibrationSample[];
}

export interface RsiProposalCard {
	readonly schema: "rsi-proposal-card/1";
	readonly id: string;
	readonly kind: RsiProposalKind;
	readonly title: string;
	readonly benefit: string;
	readonly status: RsiProposalStatus;
	readonly checkedByDefault: false;
	readonly evidence: readonly RsiEvidencePointer[];
	readonly regressionGate?: RsiRegressionGateResult;
	readonly harnessPatch?: RsiHarnessPatchPayload;
	readonly skillDraft?: RsiSkillDraftPayload;
	readonly layaRegression?: RsiLayaRegressionPayload;
	readonly appliedAt?: string;
	readonly dismissedAt?: string;
}

export interface RsiMemoryGroomSummary {
	readonly supported: boolean;
	readonly totalCount: number;
	readonly mergeCount: number;
	readonly supersedeCount: number;
	readonly compressCount: number;
	readonly unsupportedReason?: string;
}

export interface RsiHealthSnapshot {
	readonly windowDays: number;
	readonly scannedSessions: number;
	readonly totalSessionsInWindow: number;
	readonly toolFailureRate: number | null;
	readonly topFailingTools: readonly {
		readonly name: string;
		readonly failures: number;
		readonly calls: number;
	}[];
	readonly routingHitRate: number | null;
	readonly manualOverrides: number;
	readonly compactionReworks: number;
	readonly totalTokens: number;
	readonly tokenSpikeSessions: number;
	readonly auditTokensUsed: number;
	readonly auditDurationMs: number;
}

export interface RsiAuditReport {
	readonly version: 1;
	readonly runId: string;
	readonly createdAt: string;
	readonly status: RsiAuditStatus;
	readonly skipReason?: string;
	readonly summaryMarkdown: string;
	readonly health: RsiHealthSnapshot;
	readonly proposals: readonly RsiProposalCard[];
	readonly blockedCandidates: readonly RsiBlockedCandidate[];
	readonly memoryGroom: RsiMemoryGroomSummary;
}

export interface RsiAuditReportSummary {
	readonly runId: string;
	readonly createdAt: string;
	readonly status: RsiAuditStatus;
	readonly scannedSessions: number;
	readonly pendingProposals: number;
	readonly totalProposals: number;
	readonly blockedCandidates: number;
	readonly auditTokensUsed: number;
	readonly auditDurationMs: number;
}

export interface RsiListReportsInput {
	readonly limit?: number;
}

export interface RsiRunAuditNowInput {
	readonly projectCwd?: string;
	readonly windowDays?: number;
}

export interface RsiApplyProposalInput {
	readonly runId: string;
	readonly proposalId: string;
	readonly targetLayer?: "project" | "global";
	readonly projectCwd?: string;
	readonly overwriteExisting?: boolean;
	readonly expectedSha256?: string;
}

export interface RsiApplyResult {
	readonly applied: boolean;
	readonly runId: string;
	readonly proposalId: string;
	readonly kind: RsiProposalKind;
	readonly targetPath?: string;
	readonly effectiveHash?: string;
	readonly appendedCases?: number;
}

export interface RsiDismissProposalInput {
	readonly runId: string;
	readonly proposalId: string;
}

export interface RsiDismissResult {
	readonly dismissed: boolean;
	readonly runId: string;
	readonly proposalId: string;
}

export interface RsiAuditRpcMap {
	readonly "rsi.listReports": (input?: RsiListReportsInput) => Promise<RsiAuditReportSummary[]>;
	readonly "rsi.getReport": (runId: string) => Promise<RsiAuditReport>;
	readonly "rsi.runAuditNow": (input?: RsiRunAuditNowInput) => Promise<RsiAuditReport>;
	readonly "rsi.applyProposal": (input: RsiApplyProposalInput) => Promise<RsiApplyResult>;
	readonly "rsi.dismissProposal": (input: RsiDismissProposalInput) => Promise<RsiDismissResult>;
}
