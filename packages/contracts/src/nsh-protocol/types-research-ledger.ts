export const RESEARCH_LEDGER_TOOL = "research_ledger";
export const RESEARCH_LEDGER_READ_TOOL = "research_ledger_read";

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
	readonly schemaVersion: 1;
	readonly projectDir: string;
	readonly currentVerdict: ResearchLedgerVerdict;
	readonly verdictRationale?: string;
	readonly linkedPlanId?: string;
	readonly hypotheses: readonly ResearchLedgerHypothesis[];
	readonly findings: readonly ResearchLedgerFinding[];
	readonly nullChecks: readonly ResearchLedgerNullCheck[];
	readonly auditMeta: ResearchLedgerAuditMeta;
}

export interface ResearchLedgerGetParams {
	readonly projectDir: string;
	readonly sessionId?: string;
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
}
