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
