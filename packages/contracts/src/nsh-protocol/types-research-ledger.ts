export type ResearchLedgerHypothesisStatus = "pending" | "testing" | "supported" | "rejected";
export type ResearchLedgerFindingVerdictClass = "supported" | "exploratory";
export type ResearchLedgerCitationValidationStatus =
	| "verified"
	| "verified_normalized"
	| "mismatch"
	| "unchecked";
export type ResearchLedgerVerdict = "signal_detected" | "no_signal_detected" | "not_tested";
export type ResearchLedgerCitationMatchedSource =
	| "session_cache"
	| "literature_vault_abstract"
	| "literature_vault_pdf";

export type ResearchLedgerFileDigestMode = "full_sha256" | "bounded_header";
export type ResearchLedgerTrackedFileRole =
	| "input_data"
	| "metadata_table"
	| "script"
	| "figure"
	| "table_output"
	| "report";

export interface TrackedFileDigest {
	readonly path: string;
	readonly role: ResearchLedgerTrackedFileRole;
	readonly mode: ResearchLedgerFileDigestMode;
	readonly digest: string;
	readonly sizeBytes: number;
	readonly mtimeMs: number;
	readonly capturedAt: string;
}

export interface ActiveResearchScope {
	readonly scopeVersion: number;
	readonly cohortLabel: string;
	readonly comparisonSpec?: string;
	readonly inclusionCriteria?: string;
	readonly manifestFiles: readonly TrackedFileDigest[];
	readonly manifestHash: string;
	readonly updatedAt: string;
	readonly updatedReason?: string;
}

export interface FindingScopeStamp {
	readonly scopeVersion: number;
	readonly cohortLabel: string;
	readonly manifestHash: string;
	readonly stampedAt: string;
}

export interface FindingScopeWaiver {
	readonly forScopeVersion: number;
	readonly reason: string;
	readonly waivedAt: string;
	readonly waivedBy: "human";
}

export type FileFreshnessStatus = "fresh" | "stale_file" | "missing_file" | "untracked";
export type ScopeAlignmentStatus = "aligned" | "scope_drift" | "waived" | "unscoped";

export interface FindingFreshnessEval {
	readonly fileFreshness: FileFreshnessStatus;
	readonly changedFiles: readonly string[];
	readonly missingFiles: readonly string[];
	readonly scopeStatus: ScopeAlignmentStatus;
	readonly scopeDiffSummary?: string;
}

export type ExecutionFactStatus = "passed" | "failed" | "unknown" | "not_run";
export type ArtifactFactStatus = "verified" | "stale" | "missing" | "unverified";
export type DomainCheckFactStatus = "signal" | "null_or_negative" | "untested" | "failed";
export type ExplanationFactStatus = "draft" | "caveated" | "deferred";

export interface EvidenceFourFacts {
	readonly execution: ExecutionFactStatus;
	readonly artifact: ArtifactFactStatus;
	readonly domainCheck: DomainCheckFactStatus;
	readonly explanation: ExplanationFactStatus;
}

export interface FindingHumanReview {
	readonly dataVerified?: boolean;
	readonly dataVerifiedAt?: string;
	readonly interpretationEndorsed?: boolean;
	readonly interpretationEndorsedAt?: string;
	readonly reviewedAtFileHash?: string;
	readonly reviewedAtScopeVersion?: number;
	readonly note?: string;
}

export type HumanReviewValidity =
	| "current"
	| "needs_recheck_file"
	| "needs_recheck_scope"
	| "needs_recheck_both";

export type ResearchLedgerFindingOrigin = "agent" | "auto_capture" | "session_extract";

export interface PendingScopeChange {
	readonly detectedAt: string;
	readonly changedFiles: readonly string[];
	readonly addedFiles: readonly string[];
	readonly removedFiles: readonly string[];
	readonly currentManifestFiles: readonly TrackedFileDigest[];
}

export interface ResearchLedgerHypothesis {
	readonly id: string;
	readonly statement: string;
	readonly status: ResearchLedgerHypothesisStatus;
	readonly independentUnit?: string;
	readonly rejectionReason?: string;
	readonly planSha256?: string;
	readonly experimentAttemptIds?: readonly string[];
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface ResearchLedgerFindingCitation {
	readonly refId: string;
	readonly snippet: string;
	readonly validationStatus: ResearchLedgerCitationValidationStatus;
	readonly matchedSource?: ResearchLedgerCitationMatchedSource;
	readonly matchedPage?: number;
	readonly overlapHint?: number;
	readonly checkedAt: string;
}

export interface ResearchLedgerFinding {
	readonly id: string;
	readonly hypothesisId?: string;
	readonly claim: string;
	readonly verdictClass: ResearchLedgerFindingVerdictClass;
	readonly statisticalSummary?: string;
	readonly scriptPaths?: readonly string[];
	readonly figurePaths?: readonly string[];
	readonly citations: readonly ResearchLedgerFindingCitation[];
	readonly createdAt: string;
	readonly origin?: ResearchLedgerFindingOrigin;
	readonly autoCaptureKey?: string;
	readonly trackedFiles?: readonly TrackedFileDigest[];
	readonly scopeStamp?: FindingScopeStamp;
	readonly scopeWaiver?: FindingScopeWaiver;
	readonly facts?: EvidenceFourFacts;
	readonly humanReview?: FindingHumanReview;
}

export interface ResearchLedgerNullCheck {
	readonly id: string;
	readonly hypothesisId?: string;
	readonly independentUnit: string;
	readonly method: string;
	readonly permutations: number;
	readonly empiricalP?: number;
	readonly mdeSummary?: string;
	readonly passed: boolean;
	readonly scriptPath?: string;
	readonly recordedAt: string;
}

export interface ResearchLedgerAuditMeta {
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly lastSessionId?: string;
	readonly lastModel?: string;
	readonly reviewHandoffId?: string;
}

export interface ResearchLedgerSnapshot {
	readonly schemaVersion: 1 | 2;
	readonly projectDir: string;
	readonly currentVerdict: ResearchLedgerVerdict;
	readonly verdictRationale?: string;
	readonly linkedPlanId?: string;
	readonly activeScope?: ActiveResearchScope;
	readonly hypotheses: readonly ResearchLedgerHypothesis[];
	readonly findings: readonly ResearchLedgerFinding[];
	readonly nullChecks: readonly ResearchLedgerNullCheck[];
	readonly auditMeta: ResearchLedgerAuditMeta;
	readonly freshnessByFindingId?: Readonly<Record<string, FindingFreshnessEval>>;
	readonly humanReviewValidityByFindingId?: Readonly<Record<string, HumanReviewValidity>>;
	readonly pendingScopeChange?: PendingScopeChange | null;
	readonly driftWarnings?: readonly string[];
}

export interface ResearchLedgerGetParams {
	readonly projectDir: string;
	readonly sessionId?: string;
}

export interface ResearchLedgerUpdateHumanReviewParams {
	readonly projectDir: string;
	readonly findingId: string;
	readonly dataVerified?: boolean;
	readonly interpretationEndorsed?: boolean;
	readonly note?: string;
}

export interface ResearchLedgerSetScopeParams {
	readonly projectDir: string;
	readonly cohortLabel: string;
	readonly comparisonSpec?: string;
	readonly inclusionCriteria?: string;
	readonly manifestPaths?: readonly string[];
	readonly updatedReason?: string;
}

export interface ResearchLedgerWaiveScopeDriftParams {
	readonly projectDir: string;
	readonly findingId: string;
	readonly reason: string;
	readonly forScopeVersion?: number;
}

export interface ResearchLedgerExtractFromSessionParams {
	readonly projectDir: string;
	readonly sessionId: string;
}

export interface ResearchLedgerExtractFromSessionResult {
	readonly snapshot: ResearchLedgerSnapshot;
	readonly extractedCount: number;
	readonly extractedFindings: number;
	readonly extractedCitations: number;
	readonly scannedEntries: number;
	readonly truncated: boolean;
}

export interface ResearchLedgerExportBundleParams {
	readonly projectDir: string;
	readonly outputPath?: string;
	readonly includeScripts?: boolean;
	readonly includeFigures?: boolean;
}

export interface ResearchLedgerExportSkippedFile {
	readonly path: string;
	readonly reason: string;
}

export interface ResearchLedgerExportBundleResult {
	readonly zipPath: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly fileCount: number;
	readonly skippedFiles: readonly ResearchLedgerExportSkippedFile[];
	readonly redactedCount: number;
}

export interface ResearchLedgerUpdatedEvent {
	readonly type: "research_ledger_updated";
	readonly projectDir: string;
	readonly updatedAt: number;
	readonly snapshot: ResearchLedgerSnapshot | null;
}

export interface NshResearchLedgerRpcMethods {
	"researchLedger.get": (input: ResearchLedgerGetParams) => Promise<ResearchLedgerSnapshot | null>;
	"researchLedger.exportBundle": (
		input: ResearchLedgerExportBundleParams,
	) => Promise<ResearchLedgerExportBundleResult>;
	"researchLedger.updateHumanReview": (
		input: ResearchLedgerUpdateHumanReviewParams,
	) => Promise<ResearchLedgerSnapshot>;
	"researchLedger.setScope": (input: ResearchLedgerSetScopeParams) => Promise<ResearchLedgerSnapshot>;
	"researchLedger.waiveScopeDrift": (
		input: ResearchLedgerWaiveScopeDriftParams,
	) => Promise<ResearchLedgerSnapshot>;
	"researchLedger.extractFromSession": (
		input: ResearchLedgerExtractFromSessionParams,
	) => Promise<ResearchLedgerExtractFromSessionResult>;
}
