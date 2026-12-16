export type MemoryProposalType = "user" | "feedback" | "project" | "reference";

export interface MemoryItem {
	id: string;
	scope: "project" | "global";
	title: string;
	content: string;
	projectCwd?: string;
	updatedAt: number;
}

export interface MemoryProposal {
	id: string;
	sourcePath: string;
	sourceSessionTitle?: string;
	title: string;
	summary: string;
	suggestedScope: "project" | "global";
	suggestedLayer?: "project" | "global";
	suggestedType?: MemoryProposalType;
	status: "pending" | "accepted" | "dismissed";
}

export interface ResolveProposalOptions {
	readonly projectCwd?: string;
	readonly editedTitle?: string;
	readonly editedContent?: string;
	readonly suggestedType?: MemoryProposalType;
	readonly idempotencyKey?: string;
}
