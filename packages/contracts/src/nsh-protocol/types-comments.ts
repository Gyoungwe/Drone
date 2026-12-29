export type ArtifactCommentAnchorKind =
	| "lines"
	| "quote"
	| "block"
	| "table_row"
	| "page"
	| "image"
	| "image_pin"
	| "image_region"
	| "web_element";

export type ArtifactCommentStatus = "draft" | "submitted" | "resolved" | "outdated";

export interface ArtifactCommentDigest {
	readonly sha256: string;
	readonly bytes: number;
	readonly imageWidth?: number;
	readonly imageHeight?: number;
	readonly capturedAt: number;
}

export interface ArtifactCommentAnchor {
	readonly kind: ArtifactCommentAnchorKind;
	readonly startLine?: number;
	readonly endLine?: number;
	readonly startOffset?: number;
	readonly endOffset?: number;
	readonly page?: number;
	readonly heading?: string;
	readonly exact?: string;
	readonly prefix?: string;
	readonly suffix?: string;
	readonly fileSha256?: string;
	readonly artifactDigest?: ArtifactCommentDigest;
	/** Normalized [0, 1] coordinates relative to natural image or rendered viewport */
	readonly x?: number;
	readonly y?: number;
	readonly width?: number;
	readonly height?: number;
	/** Natural pixel dimensions recorded at comment creation time */
	readonly imageWidth?: number;
	readonly imageHeight?: number;
	/** Structured DOM / SVG element metadata for HTML/SVG WebView artifacts */
	readonly selector?: string;
	readonly tagName?: string;
	readonly elementText?: string;
}

export interface ArtifactComment {
	readonly id: string;
	readonly projectCwd: string;
	readonly relativePath: string;
	readonly sessionId?: string;
	readonly anchor: ArtifactCommentAnchor;
	readonly body: string;
	readonly status: ArtifactCommentStatus;
	readonly outdatedReason?: "artifact_digest_changed" | "text_anchor_lost";
	readonly outdatedDetectedSha256?: string;
	readonly archivedHistory?: boolean;
	readonly reanchored?: boolean;
	readonly submittedMessageId?: string;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface ArtifactCommentRef {
	readonly id: string;
	readonly relativePath: string;
	readonly anchor: ArtifactCommentAnchor;
	readonly body: string;
	readonly reanchored?: boolean;
	readonly outdated?: boolean;
}

export interface ArtifactCommentListInput {
	readonly projectCwd: string;
	readonly relativePath?: string;
	readonly sessionId?: string;
	readonly status?: ArtifactCommentStatus | readonly ArtifactCommentStatus[];
	readonly reanchor?: boolean;
}

export interface ArtifactCommentSaveInput {
	readonly id?: string;
	readonly projectCwd: string;
	readonly relativePath: string;
	readonly sessionId?: string;
	readonly anchor: ArtifactCommentAnchor;
	readonly body: string;
	readonly status?: ArtifactCommentStatus;
}

export interface ArtifactCommentDeleteInput {
	readonly projectCwd: string;
	readonly relativePath: string;
	readonly id: string;
}

export interface ArtifactCommentDeleteResult {
	readonly deleted: boolean;
	readonly id: string;
}

export interface ArtifactCommentResolveInput {
	readonly projectCwd: string;
	readonly relativePath: string;
	readonly id: string;
	readonly resolved?: boolean;
	readonly archiveHistory?: boolean;
}

export interface ArtifactCommentReanchorInput {
	readonly projectCwd: string;
	readonly relativePath: string;
}

export interface ArtifactCommentReanchorResult {
	readonly comments: readonly ArtifactComment[];
	readonly fileSha256?: string;
	readonly artifactDigest?: ArtifactCommentDigest;
	readonly reanchoredCount: number;
	readonly outdatedCount: number;
}
