import { type Static, Type } from "typebox";
import { defineDomain } from "./define";

/**
 * V2 知识与记忆页 reads and manages the Vault through pi-knowledge's topics and host-controlled
 * actions. The host forwards queries (`pi-knowledge:read`) and explicit user-approved management
 * actions (`knowledge_health_check`, `knowledge_tidy_plan`, `pi-knowledge:tidy`,
 * `pi-knowledge:review`, Create-Only navigation skeleton init, and host reset).
 */
export const KnowledgeReadQuerySchema = Type.Union([
	Type.Literal("binding"),
	Type.Literal("overview"),
	Type.Literal("search"),
	Type.Literal("readNote"),
	Type.Literal("links"),
	Type.Literal("graph"),
	Type.Literal("categories"),
	Type.Literal("jobs"),
	Type.Literal("recentByCategory"),
	Type.Literal("reviews"),
	Type.Literal("previewReview"),
	Type.Literal("reviewHistory"),
	Type.Literal("tidyPlans"),
	Type.Literal("tidyFiles"),
	Type.Literal("tidyHistory"),
]);
export type KnowledgeReadQuery = Static<typeof KnowledgeReadQuerySchema>;

export const KnowledgeReadRequestSchema = Type.Object(
	{
		query: KnowledgeReadQuerySchema,
		input: Type.Optional(Type.Unknown()),
		/** Current project directory; absent reads stay in the shared Vault. */
		cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	},
	{ additionalProperties: false },
);
export type KnowledgeReadRequest = Static<typeof KnowledgeReadRequestSchema>;

export const KnowledgeActionSchema = Type.Union([
	Type.Literal("healthCheck"),
	Type.Literal("createTidyPlan"),
	Type.Literal("initSkeleton"),
	Type.Literal("tidyApply"),
	Type.Literal("tidyMoves"),
	Type.Literal("tidyUndo"),
	Type.Literal("modeBPlan"),
	Type.Literal("modeBApply"),
	Type.Literal("modeBUndo"),
	Type.Literal("reviewApply"),
	Type.Literal("reviewReject"),
	Type.Literal("reviewUndo"),
	Type.Literal("categoryCreate"),
	Type.Literal("categoryRename"),
	Type.Literal("categoryMerge"),
	Type.Literal("categoryDelete"),
	Type.Literal("categoryPromote"),
	Type.Literal("resetHost"),
]);
export type KnowledgeAction = Static<typeof KnowledgeActionSchema>;

export const KnowledgeActionRequestSchema = Type.Object(
	{
		action: KnowledgeActionSchema,
		input: Type.Optional(Type.Unknown()),
		cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	},
	{ additionalProperties: false },
);
export type KnowledgeActionRequest = Static<typeof KnowledgeActionRequestSchema>;

export const KnowledgeReadContract = defineDomain("knowledgeRead", {
	methods: {
		query: { args: Type.Tuple([KnowledgeReadRequestSchema]), result: Type.Unknown(), access: "desktop" },
		act: { args: Type.Tuple([KnowledgeActionRequestSchema]), result: Type.Unknown(), access: "desktop" },
	},
});

/**
 * UI projections of the extension's view models: only the fields the V2 page renders. The
 * extension stays the owner of the full schema (its library export `dist/lib.d.ts`).
 */
export interface VaultNoteView {
	path: string;
	title: string;
	kind: string;
	updatedAt?: number;
}

export interface VaultOverviewView {
	state: "unconfigured" | "bound";
	binding: { vaultId: string; revision: number; label: string } | null;
	project: string | null;
	index: { coverage: string; noteCount: number } | null;
	recentNotes: VaultNoteView[];
}

export interface VaultGraphView {
	nodes: Array<{ path: string; title: string; kind: string; category?: string; degree: number }>;
	edges: Array<{ source: string; target: string }>;
	totalNotes: number;
}

export interface VaultRecentView {
	groups: Record<string, VaultNoteView[]>;
}

export interface VaultSearchHitView {
	path: string;
	title: string;
	kind: string;
	hash: string;
	text: string;
	startLine: number;
	endLine: number;
}

export interface VaultSearchResultView {
	query: string;
	revision: number;
	bindingRevision: number;
	coverage: string;
	complete: boolean;
	hits: VaultSearchHitView[];
}

export type VaultNoteReadView =
	| { path: string; missing: true }
	| {
			path: string;
			missing: false;
			title: string;
			kind: string;
			text: string;
			startLine: number;
			endLine: number;
			totalLines: number;
			truncated: boolean;
	  };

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

export interface KnowledgeHealthFindingView {
	path: string;
	category: string;
	reason: string;
	consequence?: string;
	fixable?: boolean;
}

export interface KnowledgeHealthView {
	counts?: Record<string, number>;
	total?: number;
	items?: KnowledgeHealthFindingView[];
	indexProblems?: number;
}

export interface KnowledgeTidyMoveView {
	from: string;
	to: string;
	reason?: string;
}

export interface KnowledgeTidyPlanSummaryView {
	id: string;
	categories?: string[];
	counts?: Record<string, number>;
	files?: number;
	moves?: number;
	moveList?: KnowledgeTidyMoveView[];
	available?: boolean;
	staged?: boolean;
	alreadyStaged?: boolean;
}

export interface KnowledgeTidyFileChangeView {
	path: string;
	categories: string[];
	diff: string;
	beforeHash?: string;
	summary?: string;
}

export interface KnowledgeTidyFilesPageView {
	id: string;
	total: number;
	offset: number;
	limit: number;
	items: KnowledgeTidyFileChangeView[];
}

export interface KnowledgeTidyHistoryItemView {
	id: string;
	kind?: string;
	planId?: string;
	createdAt: number;
	undoneAt?: number;
	revertedAt?: number;
	items?: Array<{ path: string; status: string; beforeHash?: string }>;
}

export interface KnowledgeReviewItemView {
	id: string;
	path: string;
	title: string;
	status: string;
	proposalHash: string;
	expiresAt: number;
	expired: boolean;
	bindingChanged: boolean;
}

export interface KnowledgePreviewReviewView {
	id: string;
	path: string;
	title: string;
	rationale: string;
	before: string;
	after: string;
	proposalHash: string;
	canApply: boolean;
	expired: boolean;
	targetChanged: boolean;
	sources: Array<{ path: string; startLine: number; endLine: number; changed: boolean }>;
}

export interface KnowledgeReviewHistoryItemView {
	id: string;
	path: string;
	afterHash: string;
	reviewedAt: number;
	reviewMethod: string;
}

export interface KnowledgeModeBPlanInput {
	sourceVaultRoot: string;
	targetVaultRoot: string;
	subDirs?: string[];
	slugOverrides?: Record<string, string>;
	maxNonMdPerDir?: number;
	maxTableBytes?: number;
	maxPdfBytes?: number;
}

export interface KnowledgeModeBItemView {
	sourceRelPath: string;
	targetRelPath: string;
	kind: "markdown" | "canvas" | "attachment";
	sizeBytes: number;
	excluded?: boolean;
	classification?: {
		type: string;
		noteClass?: string;
		project?: string;
		status?: string;
		targetDir?: string;
		summary?: string;
		source?: string;
		isExcalidraw?: boolean;
	};
}

export interface KnowledgeModeBRunView {
	projectSlug: string;
	projectDisplayName?: string;
	runId: string;
	runSlug?: string;
	sourceRelPath: string;
	sourceAbsPath?: string;
	sourceFileUrl?: string;
	reason?: string;
	totalFiles: number;
	targetNotePath: string;
}

export interface KnowledgeModeBExternalSourceView {
	name?: string;
	sourceRelPath: string;
	sourceAbsPath?: string;
	sourceFileUrl?: string;
	reason?: string;
	entryCount: number;
}

export interface KnowledgeModeBCanvasStatsView {
	totalNodes: number;
	totalFileNodes: number;
	relinked: number;
	unchanged: number;
	externalLink: number;
	unresolved: number;
}

export interface KnowledgeModeBCanvasDiffView {
	path: string;
	changed?: boolean;
	parseError?: string;
	stats?: KnowledgeModeBCanvasStatsView;
	diff?: string;
}

export interface KnowledgeModeBDataviewRewriteView {
	path: string;
	line: number;
	oldPath: string;
	newTargets?: string[];
	replacement: string;
	kind: string;
	needsReview: boolean;
}

export interface KnowledgeModeBManualReviewView {
	path: string;
	line: number;
	kind: string;
	snippet: string;
	oldPaths?: string[];
	suggestion?: string;
}

export interface KnowledgeModeBPlanView {
	schema: "knowledge-mode-b/1";
	planId: string;
	sourceVaultRoot: string;
	targetVaultRoot: string;
	createdAt?: number;
	projectSlugs: Record<string, string>;
	projectDisplayNames: Record<string, string>;
	items: KnowledgeModeBItemView[];
	dirMap: Record<string, string[]>;
	computeRuns: KnowledgeModeBRunView[];
	externalSources: KnowledgeModeBExternalSourceView[];
	aiClassifyCandidates?: Array<{ path: string; title: string; excerpt300: string }>;
	skippedSummary: {
		computeDirs: number;
		externalToolDirs: number;
		nonWhitelistedFiles: number;
		oversizedTables: number;
		oversizedPdfs: number;
	};
	canvasDiffs?: KnowledgeModeBCanvasDiffView[];
	dataviewRewrites?: KnowledgeModeBDataviewRewriteView[];
	manualReviewItems?: KnowledgeModeBManualReviewView[];
}

export interface KnowledgeModeBApplyResultView {
	batchId: string;
	planId: string;
	targetVaultRoot: string;
	copiedMarkdown: number;
	copiedCanvas: number;
	copiedAttachments: number;
	generatedRuns: number;
	generatedIndexes: number;
	totalOutputBytes?: number;
	canvasResults?: KnowledgeModeBCanvasDiffView[];
	dataviewSummary?: {
		dqlBlocks: number;
		dataviewJsBlocks: number;
		dqlRewrites: KnowledgeModeBDataviewRewriteView[];
		manualReviewItems: KnowledgeModeBManualReviewView[];
	};
	errors?: Array<{ path: string; error: string }>;
}

export interface KnowledgeModeBUndoResultView {
	batchId: string;
	removed: number;
	missing: number;
}

export interface KnowledgeReadApi {
	knowledgeRead(request: KnowledgeReadRequest): Promise<unknown>;
	knowledgeAct(request: KnowledgeActionRequest): Promise<unknown>;
}

export type * from "./knowledge-categories";
