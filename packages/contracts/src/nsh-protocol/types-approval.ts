export type ApprovalScenario =
	| "credential_grant"
	| "mcp_read"
	| "mcp_write"
	| "bash_read"
	| "bash_exec"
	| "bash_irreversible"
	| "ssh_command"
	| "path_outside"
	| "protected_write"
	| "project_trust"
	| "bot_definition"
	| "resource_proposal"
	| "ui_customization"
	| "other";

export type ContextualDecisionEffect =
	| "deny"
	| "allow_once"
	| "allow_session_exact"
	| "allow_session_prefix"
	| "allow_project_rule"
	| "allow_mcp_server_readonly"
	| "allow_mcp_tool_always"
	| "grant_credential_project"
	| "grant_credential_global"
	| "grant_credential_with_mcp"
	| "resource_install_global"
	| "resource_install_project"
	| "resource_enable_project"
	| "resource_enable_global"
	| "resource_update"
	| "resource_dedup_archive"
	| "resource_dismiss_session";

export interface ContextualApprovalOption {
	readonly id: string;
	readonly effect: ContextualDecisionEffect;
	readonly label: string;
	readonly description?: string;
	readonly recommended?: boolean;
	readonly tone?: "primary" | "default" | "warn" | "destructive";
	readonly shortcut?: string;
	readonly scopeSummary?: string;
}

export interface PermissionCredentialConsumer {
	readonly kind: "plugin" | "mcp_server";
	readonly id: string;
	readonly label: string;
}

export interface PermissionCredentialContext {
	readonly provider: string;
	readonly providerDisplayName: string;
	readonly hasStoredAccount: boolean;
	readonly existingAccountScopeHint?: string;
	readonly targetConsumers: readonly PermissionCredentialConsumer[];
	readonly allowedDomains: readonly string[];
	readonly envKeys: readonly string[];
	readonly keyGuideUrl?: string;
}

export type ResourceProposalType =
	| "install_missing"
	| "enable_existing"
	| "update_upstream"
	| "dedup_archive";

export type ResourceSourceOrigin = "drone_bundled" | "local_ag" | "cached_upstream" | "mixed";

export interface ResourceProposalFailedItemDto {
	readonly name: string;
	readonly error: string;
}

export interface ResourceProposalApplyReceipt {
	readonly requestId?: string;
	readonly sessionId?: string;
	readonly proposalId?: string;
	readonly targetId: string;
	readonly proposalType: ResourceProposalType;
	readonly applied: boolean;
	readonly effectiveScope?: "global" | "project";
	readonly reloaded: boolean;
	readonly pendingReload: boolean;
	readonly reloadSkippedByCancel?: boolean;
	readonly matchedSessions?: number;
	readonly reloadError?: string;
	readonly errorCode?: string;
	readonly message?: string;
	readonly cancelled?: boolean;
	readonly requiresRePreview?: boolean;
	readonly sourceOrigin?: ResourceSourceOrigin;
	readonly bundleSha256?: string;
	readonly failedItems?: readonly ResourceProposalFailedItemDto[];
}

export interface ResourceProposalReceiptEvent {
	readonly type: "resource_proposal_receipt";
	readonly sessionId: string;
	readonly requestId?: string;
	readonly receipt: ResourceProposalApplyReceipt;
	readonly at: number;
}

export interface PermissionResourceProposalContext {
	readonly resourceKind?: string;
	readonly targetPath?: string;
	readonly summary?: string;
	readonly metadata?: Readonly<Record<string, string>>;
	readonly proposalType?: ResourceProposalType;
	readonly targetId?: string;
	readonly title?: string;
	readonly sourceRepo?: string;
	readonly sourceOrigin?: ResourceSourceOrigin;
	readonly currentlyDisabledGlobally?: boolean;
	readonly license?: string;
	readonly itemCountSummary?: string;
	readonly runtimeBadge?: string;
	readonly runtimeReady?: boolean;
	readonly securityBadge?: string;
	readonly diffSummary?: string;
	readonly archiveTargets?: readonly string[];
}

export interface ApproveActionOptionPayload {
	readonly optionId: string;
	readonly feedback?: string;
	readonly extraConsumerIds?: readonly string[];
}

export interface AskQuestionOptionObject {
	readonly label: string;
	readonly description?: string;
	readonly recommended?: boolean;
}

export type AskQuestionOption = string | AskQuestionOptionObject;

export interface AskQuestionRecommendation {
	readonly value: string;
	readonly reason: string;
	readonly confidence?: "high" | "medium" | "low";
	readonly basedOn?: readonly string[];
}

export interface AskRequestSource {
	readonly botName: string;
	readonly taskSummary?: string;
}
