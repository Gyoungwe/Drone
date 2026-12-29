export type MemoryProposalType = "user" | "feedback" | "project" | "reference";
export type MemoryProposalBasis = "user-stated" | "ask-user-confirmed";
export type MemoryGroomAction = "merge" | "supersede" | "compress";

export interface MemoryItem {
	id: string;
	scope: "project" | "global";
	title: string;
	content: string;
	projectCwd?: string;
	type?: MemoryProposalType;
	host?: string;
	editedByUser?: boolean;
	locked?: boolean;
	updatedAt: number;
}

export interface MemoryProposal {
	id: string;
	sourcePath: string;
	sourceSessionId?: string;
	sourceSessionTitle?: string;
	sourceProjectCwd?: string;
	readonly legacyUnscoped?: boolean;
	title: string;
	summary: string;
	basis?: MemoryProposalBasis;
	userQuote?: string;
	suggestedScope: "project" | "global";
	suggestedLayer?: "project" | "global";
	suggestedType?: MemoryProposalType;
	host?: string;
	status: "pending" | "accepted" | "dismissed";
}

export interface MemoryProposalListFilter {
	readonly sessionId?: string;
	readonly projectCwd?: string;
	readonly includeLegacy?: boolean;
}

export interface RecentAcceptedMemoryFilter {
	readonly sessionId?: string;
	readonly projectCwd?: string;
	readonly scope?: "session" | "project";
	readonly limit?: number;
}

export interface RecentAcceptedMemory {
	readonly id: string;
	readonly title: string;
	readonly layer: "project" | "global";
	readonly file?: string;
	readonly projectCwd?: string;
	readonly sessionId?: string;
	readonly source: "proposal" | "memory_save";
	readonly acceptedAt: number;
	readonly revisionId?: string;
}

export interface ResolveProposalOptions {
	readonly projectCwd?: string;
	readonly expectedSessionId?: string;
	readonly editedTitle?: string;
	readonly editedContent?: string;
	readonly suggestedType?: MemoryProposalType;
	readonly host?: string;
	readonly idempotencyKey?: string;
}

export interface MemoryGroomDiffItem {
	readonly file: string;
	readonly before: string;
	readonly after: string | null;
}

export interface MemoryGroomSuggestion {
	readonly id: string;
	readonly scope: "project" | "global";
	readonly projectCwd?: string;
	readonly action: MemoryGroomAction;
	readonly title: string;
	readonly reason: string;
	readonly type?: MemoryProposalType;
	readonly host?: string;
	readonly affectedIds: readonly string[];
	readonly affectedFiles: readonly string[];
	readonly before: string;
	readonly after: string;
	readonly diff: readonly MemoryGroomDiffItem[];
	readonly baselineHash: string;
	readonly userProtected: boolean;
}

export interface MemoryGroomPreviewInput {
	readonly scope?: "project" | "global";
	readonly projectCwd?: string;
	readonly limit?: number;
}

export interface MemoryGroomPreviewResult {
	readonly supported: boolean;
	readonly unsupportedReason?: string;
	readonly suggestions: readonly MemoryGroomSuggestion[];
}

export interface MemoryGroomApplyInput {
	readonly proposalId: string;
	readonly baselineHash: string;
	readonly scope?: "project" | "global";
	readonly projectCwd?: string;
}

export interface MemoryGroomApplyResult {
	readonly applied: true;
	readonly proposalId: string;
	readonly action: MemoryGroomAction;
	readonly affectedIds: readonly string[];
	readonly revisionIds: readonly number[];
}

export type MemoryRiskTier = "L1_AUTO" | "L2_AUTO_ARCHIVE";
export type MemoryActivityOrigin = "auto_chat" | "ask_user" | "sleep_tidy" | "tool_save" | "user_manual";
export type MemoryActivityAction =
	| "add"
	| "supersede"
	| "consolidate"
	| "archive"
	| "promote_core"
	| "demote_core";
export type MemoryConflictDecision = "keep_existing" | "adopt_new" | "keep_both";
export type MemoryPolicyMode = "auto_reversible" | "strict_approval";

export interface CoreProfileItem {
	readonly id: string;
	readonly layer: "global" | "project";
	readonly category: string;
	readonly text: string;
	readonly locked: boolean;
	readonly origin: string;
	readonly updatedAt: string;
	readonly projectCwd?: string;
}

export interface CoreProfileSnapshot {
	readonly global: CoreProfileItem[];
	readonly project: CoreProfileItem[];
	readonly maxTotal: number;
}

export interface MemoryActivityEntry {
	readonly v: 1;
	readonly activityId: string;
	readonly undoGroupId?: string;
	readonly createdAt: string;
	readonly sessionId?: string;
	readonly projectCwd?: string;
	readonly layer: "global" | "project" | "core_profile";
	readonly riskTier: MemoryRiskTier;
	readonly origin: MemoryActivityOrigin;
	readonly action: MemoryActivityAction;
	readonly summary: string;
	readonly targetId?: string;
	readonly affectedFiles: string[];
	readonly archiveIds: string[];
	readonly revisionIds: number[];
	readonly reversible: boolean;
	readonly locked?: boolean;
	readonly undoneAt?: string;
}

export interface MemoryArchiveEntry {
	readonly v: 1;
	readonly archiveId: string;
	readonly originalFile: string;
	readonly originalContent: string;
	readonly excerpt?: string;
	readonly entrySnapshot?: Record<string, unknown>;
	readonly replacedAt: string;
	readonly replacedBy?: string;
	readonly reason: string;
	readonly undoGroupId?: string;
	readonly layer: "global" | "project";
	readonly projectCwd?: string;
}

export interface MemoryConflictItem {
	readonly conflictId: string;
	readonly createdAt: string;
	readonly layer: "global" | "project" | "core_profile";
	readonly projectCwd?: string;
	readonly reason: string;
	readonly existingId?: string;
	readonly existingFile?: string;
	readonly existingText: string;
	readonly existingLocked: boolean;
	readonly candidateText: string;
	readonly candidateOrigin: string;
	readonly candidateMeta?: Record<string, unknown>;
	readonly resolvedAt?: string;
	readonly decision?: MemoryConflictDecision;
}

export interface MemoryPolicySettings {
	readonly mode: MemoryPolicyMode;
}

export interface MemoryLedgerChangedEvent {
	readonly type: "memory_ledger_changed";
	readonly version: number;
	readonly scope: "global" | "project" | "core_profile";
	readonly projectCwd?: string;
	readonly deltaSummary: string;
	readonly activityId?: string;
}

export interface MemoryGroomSuggestedEvent {
	readonly type: "memory_groom_suggested";
	readonly projectCwd: string;
	readonly applicableCount: number;
	readonly suggestedAt: number;
}

export interface ListCoreProfileInput {
	readonly projectCwd?: string;
}

export interface UpsertCoreProfileInput {
	readonly id?: string;
	readonly layer: "global" | "project";
	readonly projectCwd?: string;
	readonly category: string;
	readonly text: string;
	readonly locked?: boolean;
	readonly confirmLockedOverwrite?: boolean;
}

export interface DemoteCoreProfileInput {
	readonly id: string;
	readonly scope?: "global" | "project";
	readonly projectCwd?: string;
}

export interface DemoteCoreProfileResult {
	readonly demoted: true;
	readonly id: string;
	readonly targetPath?: string;
}

export interface ToggleMemoryLockInput {
	readonly id: string;
	readonly locked: boolean;
	readonly projectCwd?: string;
}

export interface ToggleMemoryLockResult {
	readonly id: string;
	readonly locked: boolean;
	readonly updatedAt: string;
}

export interface ListMemoryActivityInput {
	readonly sessionId?: string;
	readonly projectCwd?: string;
	readonly limit?: number;
}

export interface UndoMemoryActivityInput {
	readonly activityId?: string;
	readonly undoGroupId?: string;
}

export interface UndoMemoryActivityResult {
	readonly undone: true;
	readonly restoredFiles: string[];
	readonly removedFiles: string[];
}

export interface ListMemoryArchiveInput {
	readonly scope?: "global" | "project";
	readonly projectCwd?: string;
	readonly limit?: number;
}

export interface RestoreMemoryArchiveInput {
	readonly archiveId: string;
	readonly projectCwd?: string;
}

export interface ListMemoryConflictsInput {
	readonly projectCwd?: string;
}

export interface ResolveMemoryConflictInput {
	readonly conflictId: string;
	readonly decision: MemoryConflictDecision;
}

export interface ResolveMemoryConflictResult {
	readonly resolved: true;
}

export interface NshMemoryLifecycleRpcMethods {
	"memory.listCoreProfile": (input?: ListCoreProfileInput) => Promise<CoreProfileSnapshot>;
	"memory.upsertCoreProfile": (input: UpsertCoreProfileInput) => Promise<CoreProfileItem>;
	"memory.demoteCoreProfile": (input: DemoteCoreProfileInput) => Promise<DemoteCoreProfileResult>;
	"memory.toggleLock": (input: ToggleMemoryLockInput) => Promise<ToggleMemoryLockResult>;
	"memory.listActivity": (input?: ListMemoryActivityInput) => Promise<MemoryActivityEntry[]>;
	"memory.undoActivity": (input: UndoMemoryActivityInput) => Promise<UndoMemoryActivityResult>;
	"memory.listArchive": (input?: ListMemoryArchiveInput) => Promise<MemoryArchiveEntry[]>;
	"memory.restoreArchive": (input: RestoreMemoryArchiveInput) => Promise<MemoryItem>;
	"memory.listConflicts": (input?: ListMemoryConflictsInput) => Promise<MemoryConflictItem[]>;
	"memory.resolveConflict": (input: ResolveMemoryConflictInput) => Promise<ResolveMemoryConflictResult>;
	"memory.getPolicy": () => Promise<MemoryPolicySettings>;
	"memory.setPolicy": (input: MemoryPolicySettings) => Promise<MemoryPolicySettings>;
}
