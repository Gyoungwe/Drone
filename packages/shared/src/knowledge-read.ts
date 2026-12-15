export type KnowledgeReadQuery =
	| "binding"
	| "overview"
	| "search"
	| "readNote"
	| "links"
	| "graph"
	| "categories"
	| "jobs"
	| "recentByCategory"
	| "reviews"
	| "previewReview"
	| "reviewHistory"
	| "tidyPlans"
	| "tidyFiles"
	| "tidyHistory";

export type KnowledgeAction =
	| "healthCheck"
	| "createTidyPlan"
	| "initSkeleton"
	| "tidyApply"
	| "tidyMoves"
	| "tidyUndo"
	| "modeBPlan"
	| "modeBApply"
	| "modeBUndo"
	| "reviewApply"
	| "reviewReject"
	| "reviewUndo"
	| "categoryCreate"
	| "categoryRename"
	| "categoryMerge"
	| "categoryDelete"
	| "categoryPromote"
	| "resetHost";

export interface KnowledgeSkeletonItem {
	path: string;
	status: "exists" | "will-create" | "created" | "kept";
	previewContent: string;
}

export interface KnowledgeSkeletonResult {
	vaultRoot: string;
	dryRun: boolean;
	items: KnowledgeSkeletonItem[];
	createdCount: number;
	keptCount: number;
}
