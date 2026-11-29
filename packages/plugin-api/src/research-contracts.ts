/**
 * Research contract vocabulary shared by the research, capability, decision and
 * execution layers: status unions, decision building blocks and the content
 * hashes that bind a decision to the exact proposal it authorizes.
 */
import { type ContractParentRef, contractContentHash, type VersionedResearchContract } from "./knowledge.js";

export interface ContractMigration {
	readonly fromSchemaVersion: number;
	readonly toSchemaVersion: number;
	readonly migrationId: string;
	readonly migratedAt: string;
}

export type ResearchCaseStatus = "active" | "paused" | "blocked" | "completed" | "archived";

export type CapabilityRequestStatus = "open" | "researching" | "resolved" | "blocked" | "cancelled";

/** A capability can be recommended before it is registered or enabled. */
export interface CapabilityAvailability {
	readonly recommendedVersionRef?: ContractParentRef;
	readonly registeredVersionRef?: ContractParentRef;
	readonly enabledVersionRef?: ContractParentRef;
}

export type CapabilityVersionStatus = "candidate" | "recommended" | "enabled" | "retired";

export type CapabilityCandidateStatus = "described" | "recommended" | "registered" | "enabled" | "rejected";

export type EnvironmentReadiness = "unknown" | "ready" | "not-ready";

export type CapabilityValidationKind = "static" | "fixture" | "scientific";
export type CapabilityValidationStatus = "passed" | "failed" | "blocked" | "not-run";

export interface DecisionFinding {
	readonly id: string;
	readonly text: string;
	readonly parentRefs: readonly ContractParentRef[];
}

export interface DecisionCandidate {
	readonly id: string;
	readonly title: string;
	readonly method?: string;
	readonly expectedBenefit?: string;
	readonly tradeoffs: readonly string[];
	readonly resources: readonly string[];
	readonly risks: readonly string[];
	readonly authorizationActions: readonly string[];
	readonly parentRefs: readonly ContractParentRef[];
}

/** A bounded action shown in a decision card. Authorization is explicit per action. */
export interface DecisionAuthorizationAction {
	readonly id: string;
	readonly label: string;
	readonly description?: string;
	readonly risk?: "low" | "high";
	readonly scope?: readonly string[];
}

export interface DecisionAuthorizationScope {
	readonly actions: readonly DecisionAuthorizationAction[];
	readonly writeRoots?: readonly string[];
	readonly hosts?: readonly string[];
	readonly workflows?: readonly string[];
	readonly capabilityVersionRef?: ContractParentRef;
	readonly workflowRef?: ContractParentRef;
}

export interface DecisionQuestion {
	readonly id: string;
	readonly question: string;
	readonly options?: readonly string[];
	readonly type?: "single" | "multi" | "text";
	readonly required?: boolean;
	readonly allowCustomText?: boolean;
	/** A recommendation is optional and is never treated as a submitted answer. */
	readonly recommendation?: string;
}

export type DecisionProposalStatus = "draft" | "pending" | "accepted" | "rejected" | "expired";

export type DecisionStatus = "accepted" | "rejected" | "revoked" | "superseded";

export type RunAttemptStatus =
	| "queued"
	| "running"
	| "succeeded"
	| "failed"
	| "blocked"
	| "cancelled"
	| "unknown"
	| "delivery_failed"
	| "replay-failed";

export interface DecisionProposalFreshness {
	readonly proposalHash?: string;
	readonly contextHash?: string;
	readonly capabilityHash?: string;
	readonly workflowHash?: string;
	readonly now?: string;
}

export interface DecisionSelection {
	readonly choice?: string;
	readonly choices?: readonly string[];
	readonly customText?: string;
	readonly notes?: string;
	readonly authorizedActionIds?: readonly string[];
	readonly authorizationScopeHash?: string;
}

export interface DecisionFromProposalInput extends DecisionSelection, DecisionProposalFreshness {
	readonly id: string;
	readonly status?: Extract<DecisionStatus, "accepted" | "rejected">;
	readonly decidedAt?: string;
}

/** Hash a contract without trusting a persisted contentHash field; audit lineage is excluded. */
export function computeResearchContractHash<T extends VersionedResearchContract>(value: T): string {
	const {
		contentHash: _contentHash,
		decisionHash: _decisionHash,
		lineage: _lineage,
		...body
	} = value as T & {
		decisionHash?: unknown;
		lineage?: unknown;
	};
	return contractContentHash(body);
}

/** Stable hash for the decision payload selected by a user. */
export function decisionChoiceHash(input: {
	readonly proposalHash: string;
	readonly choice?: string;
	readonly choices?: readonly string[];
	readonly customText?: string;
	readonly notes?: string;
}): string {
	return contractContentHash({
		proposalHash: input.proposalHash,
		choice: input.choice,
		choices: input.choices ? [...input.choices] : undefined,
		customText: input.customText,
		notes: input.notes,
	});
}

/** Scope hash deliberately includes moving capability/workflow references. */
export function decisionAuthorizationScopeHash(scope: DecisionAuthorizationScope | undefined): string {
	return contractContentHash(scope ?? { actions: [] });
}
