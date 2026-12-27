import type { BaseLiteratureRecord } from "./client-types.ts";

export interface LiteratureSuggestedMetadata {
	title?: string;
	authors?: string;
	journal?: string;
	year?: number;
	doi?: string;
	abstractEn?: string;
	abstractZh?: string;
}

export interface LiteratureRecord extends BaseLiteratureRecord {
	managedPath?: string;
	sourcePath?: string;
	sha256?: string;
	pageCount?: number;
	lastPage?: number;
	suggestedMetadata?: LiteratureSuggestedMetadata;
}

export interface LiteratureOutlineItem {
	title: string;
	page: number;
	level: number;
}

export interface LiteratureSearchHit {
	page: number;
	snippet: string;
	matchCount: number;
}

export interface LiteratureCitation {
	page?: number;
	label: string;
	snippet?: string;
}

export interface LiteratureAskTurn {
	role: "user" | "assistant";
	text: string;
}

export interface LiteratureAskOptions {
	passage?: string;
	page?: number;
	history?: readonly LiteratureAskTurn[];
}

export interface LiteratureUpdatePatch {
	title?: string;
	authors?: string;
	journal?: string;
	year?: number;
	category?: string;
	doi?: string;
	abstractZh?: string;
	abstractEn?: string;
	verification?: "verified" | "pending" | "conflict";
	lastPage?: number;
}

export interface LiteratureExcerptPayload {
	title?: string;
	quote?: string;
	translation?: string;
	qaSummary?: string;
	page?: number;
	tags?: readonly string[];
}

export type LiteratureRefinedBlockKind = "heading" | "paragraph" | "code" | "list" | "caption" | "figure";

export interface LiteratureRefinedBlock {
	kind: LiteratureRefinedBlockKind;
	level?: number;
	text?: string;
	imageUrl?: string;
	width?: number;
	height?: number;
}

export interface LiteraturePreviewOptions {
	quality?: "fast" | "standard" | "high";
	dpi?: number;
	maxEdgePx?: number;
}

export interface LiteraturePreviewResult {
	html: string;
	pages: number;
	pageCount: number;
	text?: string;
	blocks?: LiteratureRefinedBlock[];
}

export interface LiteraturePageDimension {
	readonly page: number;
	readonly width: number;
	readonly height: number;
}

export interface LiteraturePageMetricsResult {
	readonly paperId: string;
	readonly pageCount: number;
	readonly pages: readonly LiteraturePageDimension[];
}

export interface LiteratureAnnotationRect {
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
}

export type LiteratureAnnotationKind = "highlight" | "area" | "note" | "underline" | "bookmark";
export type LiteratureAnnotationColor = "yellow" | "green" | "blue" | "pink" | "purple";

export interface LiteratureAnnotation {
	readonly id: string;
	readonly paperId: string;
	readonly page: number;
	readonly kind: LiteratureAnnotationKind;
	readonly color: LiteratureAnnotationColor;
	readonly rects?: readonly LiteratureAnnotationRect[];
	readonly sortIndex: string;
	readonly quote: string;
	readonly comment?: string;
	readonly note?: string;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface CreateLiteratureAnnotationInput {
	readonly id?: string;
	readonly page: number;
	readonly kind: LiteratureAnnotationKind;
	readonly color: LiteratureAnnotationColor;
	readonly rects?: readonly LiteratureAnnotationRect[];
	readonly quote?: string;
	readonly comment?: string;
	readonly note?: string;
}

export interface UpdateLiteratureAnnotationPatch {
	readonly page?: number;
	readonly kind?: LiteratureAnnotationKind;
	readonly color?: LiteratureAnnotationColor;
	readonly rects?: readonly LiteratureAnnotationRect[];
	readonly quote?: string;
	readonly comment?: string;
	readonly note?: string;
}

export interface LiteratureExportAnnotationsOptions {
	readonly annotationIds?: readonly string[];
	readonly includeAbstract?: boolean;
	readonly title?: string;
	readonly tags?: readonly string[];
}

export interface LiteratureSaveExcerptResult {
	readonly path: string;
	readonly title: string;
}

export interface LiteratureDeleteAnnotationResult {
	readonly deleted: boolean;
	readonly id: string;
}

export interface NshKnowledgeRpcMethods {
	"literature.pageMetrics": (paperId: string) => Promise<LiteraturePageMetricsResult>;
	"literature.annotations.list": (paperId: string) => Promise<LiteratureAnnotation[]>;
	"literature.annotations.create": (
		paperId: string,
		input: CreateLiteratureAnnotationInput,
	) => Promise<LiteratureAnnotation>;
	"literature.annotations.update": (
		paperId: string,
		annotationId: string,
		patch: UpdateLiteratureAnnotationPatch,
	) => Promise<LiteratureAnnotation>;
	"literature.annotations.delete": (
		paperId: string,
		annotationId: string,
	) => Promise<LiteratureDeleteAnnotationResult>;
	"literature.annotations.exportToVault": (
		paperId: string,
		options?: LiteratureExportAnnotationsOptions,
	) => Promise<LiteratureSaveExcerptResult>;
	"literature.listAnnotations": (paperId: string) => Promise<LiteratureAnnotation[]>;
	"literature.saveAnnotation": (
		paperId: string,
		input: CreateLiteratureAnnotationInput | (UpdateLiteratureAnnotationPatch & { readonly id: string }),
	) => Promise<LiteratureAnnotation>;
	"literature.deleteAnnotation": (
		paperId: string,
		annotationId: string,
	) => Promise<LiteratureDeleteAnnotationResult>;
	"literature.saveExcerptToVault": (
		paperId: string,
		payload: LiteratureExcerptPayload,
	) => Promise<LiteratureSaveExcerptResult>;
	"knowledge.listProposalHistory": (
		projectCwd?: string,
		limit?: number,
	) => Promise<KnowledgeProposalHistoryItem[]>;
	"knowledge.undoProposal": (
		id: string,
		expectedHash: string,
		projectCwd?: string,
	) => Promise<{
		readonly undone: true;
		readonly id: string;
		readonly status?: "reverted";
		readonly relPath?: string;
		readonly tier?: KnowledgeProposalTier;
	}>;
	"knowledge.resolveProposalBatch": (
		items: readonly KnowledgeBatchResolveItem[],
	) => Promise<KnowledgeBatchResolveResult>;
}

export interface KnowledgeRelationItem {
	readonly path: string;
	readonly title: string;
	readonly tags: readonly string[];
	readonly sharedTags?: readonly string[];
}

export interface KnowledgeRelations {
	readonly path: string;
	readonly backlinks: readonly KnowledgeRelationItem[];
	readonly related: readonly KnowledgeRelationItem[];
}

export type KnowledgeProposalTier = "K1" | "K2" | "K3";

export interface KnowledgeProposal {
	id: string;
	proposalHash: string;
	title: string;
	targetPath: string;
	summary: string;
	kind: "create" | "update";
	tier?: KnowledgeProposalTier;
	batchId?: string;
	autoApplied?: boolean;
	sourceProjectCwd?: string;
	sourceProjectName?: string;
	sourceSessionTitle?: string;
	modelReviewSummary?: string;
	diffPreview?: string;
	createdAt: string;
	status: "pending" | "applied" | "rejected";
}

export type KnowledgeProposalSummary = KnowledgeProposal;

export interface KnowledgeProposalPreview {
	id: string;
	proposalHash: string;
	title: string;
	targetPath: string;
	tier?: KnowledgeProposalTier;
	batchId?: string;
	autoApplied?: boolean;
	diffPreview: string;
	proposedMarkdown: string;
	currentMarkdown?: string;
	modelReviewSummary?: string;
	warnings?: string[];
}

export interface ResolveKnowledgeProposalOptions {
	readonly proposalHash?: string;
	readonly projectCwd?: string;
}

export interface KnowledgeProposalResolution {
	id: string;
	status: "applied" | "rejected";
	targetPath?: string;
}

export interface KnowledgeProposalHistoryItem {
	readonly id: string;
	readonly relPath: string;
	readonly title: string;
	readonly tier: KnowledgeProposalTier;
	readonly status: "applied" | "rejected" | "reverted";
	readonly autoApplied: boolean;
	readonly reviewedAt: string;
	readonly afterHash?: string | null;
	readonly beforeHash?: string | null;
	readonly summary?: string;
	readonly reversible: boolean;
	readonly batchId?: string;
	readonly sourceProjectCwd?: string;
}

export interface KnowledgeChangeSet {
	readonly batchId: string;
	readonly title: string;
	readonly createdAt: string;
	readonly items: KnowledgeProposalSummary[];
}

export interface KnowledgeBatchResolveItem {
	readonly id: string;
	readonly proposalHash: string;
	readonly decision: "approve" | "reject";
	readonly projectCwd?: string;
}

export interface KnowledgeBatchResolveResult {
	readonly results: Array<{
		readonly id: string;
		readonly ok: boolean;
		readonly status?: string;
		readonly targetPath?: string;
		readonly code?: string;
		readonly error?: string;
	}>;
}

export interface KnowledgeActivityEvent {
	readonly type: "knowledge_activity";
	readonly action: "k1_created" | "k2_appended" | "k3_staged" | "reverted" | "batch_resolved";
	readonly id?: string;
	readonly proposalId?: string;
	readonly relPath?: string;
	readonly title?: string;
	readonly tier?: KnowledgeProposalTier;
	readonly projectCwd?: string;
	readonly afterHash?: string | null;
	readonly summary?: string;
	readonly count?: number;
	readonly succeededIds?: readonly string[];
}
