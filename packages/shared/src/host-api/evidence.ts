/**
 * Evidence overview projection types.
 *
 * The `evidence:*` host IPC and its default pane are retired (T634); evidence
 * surfaces are plugin contributions. These shapes remain only as the return
 * types of the backend `AnalysisEvidenceService` until that service retires.
 */
export interface EvidenceCheckpointSummary {
	id: string;
	analysisId: string;
	assay: string;
	createdAt: string;
	files: { path: string; kind: string; bytes: number; sha256: string }[];
	environmentFingerprint?: string;
	replayReady: boolean;
}

export interface EvidenceBranchSummary {
	id: string;
	checkpointId: string;
	workspace: string;
	status: "preparing" | "ready" | "failed";
}

interface EvidenceReplaySummary {
	id: string;
	checkpointId: string;
	status: "reproduced" | "failed";
	detail: string;
	outputChecks: { path: string; matched: boolean }[];
	environmentMatched: boolean;
	completedAt: string;
}

export interface CapabilityEvidenceCard {
	id: string;
	analysisId: string;
	capabilityId: string;
	requestRef?: string;
	versionRef?: string;
	/** Immutable execution snapshot; distinct from a validation evidence capsule. */
	checkpointRef?: string;
	evidenceCapsuleRef?: string;
	evidenceState:
		| "observed"
		| "reproduced"
		| "verified"
		| "partial"
		| "stale"
		| "unsupported"
		| "unknown"
		| "blocked";
	claimState: "supported" | "mixed" | "inferred" | "hypothesis" | "unsupported";
	capabilityState: "candidate" | "recommended" | "registered" | "enabled" | "retired";
	reuseLevel: "navigation-only" | "evidence-eligible" | "validated-capability" | "reproduced-capability";
	validationScope?: "fixture" | "integration" | "real-data" | "scientific-review";
	freshness: "fresh" | "stale" | "unknown";
	scientificallyVerified: boolean;
	gates: { id: string; status: "blocked" | "review" | "not-recorded"; detail: string }[];
	runRefs: string[];
	artifactRefs: { path: string; sha256: string }[];
	receiptRefs: string[];
}

export interface EvidenceOverview {
	analyses: { id: string; question: string; assay: string; stage: string; artifactCount: number }[];
	capabilities: CapabilityEvidenceCard[];
	checkpoints: EvidenceCheckpointSummary[];
	branches: EvidenceBranchSummary[];
	replays: EvidenceReplaySummary[];
}
