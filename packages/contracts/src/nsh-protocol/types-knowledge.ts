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

export type LiteratureAnnotationKind = "highlight" | "underline" | "note" | "bookmark";
export type LiteratureAnnotationColor = "yellow" | "green" | "blue" | "pink";

export interface LiteratureAnnotation {
	readonly id: string;
	readonly paperId: string;
	readonly page: number;
	readonly kind: LiteratureAnnotationKind;
	readonly color: LiteratureAnnotationColor;
	readonly quote: string;
	readonly note?: string;
	readonly createdAt: number;
	readonly updatedAt: number;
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

export interface KnowledgeProposal {
	id: string;
	proposalHash: string;
	title: string;
	targetPath: string;
	summary: string;
	kind: "create" | "update";
	sourceProjectCwd?: string;
	sourceProjectName?: string;
	sourceSessionTitle?: string;
	modelReviewSummary?: string;
	diffPreview?: string;
	createdAt: string;
	status: "pending" | "applied" | "rejected";
}

export interface KnowledgeProposalPreview {
	id: string;
	proposalHash: string;
	title: string;
	targetPath: string;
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
