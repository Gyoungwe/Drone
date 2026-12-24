export interface ChatInlineImage {
	readonly path: string;
	readonly relativePath?: string;
	readonly title?: string;
	readonly mimeType?: string;
	readonly source: "show_image" | "deliver_files";
	readonly exists?: boolean;
	readonly toolCallId?: string;
}

export interface WorkspaceImageThumbnail {
	readonly path: string;
	readonly mimeType: string;
	readonly dataUrl: string;
	readonly width?: number;
	readonly height?: number;
	readonly originalBytes?: number;
	readonly isThumbnail: boolean;
}

export interface WorkspaceReadImageThumbnailInput {
	readonly path: string;
	readonly cwd?: string;
	readonly maxWidth?: number;
}

export interface WorkspacePathInput {
	readonly path: string;
	readonly cwd?: string;
}

export interface WorkspaceRevealResult {
	readonly ok: boolean;
	readonly path: string;
}

export interface WorkspaceCopyImageResult {
	readonly ok: boolean;
	readonly mimeType: string;
}

export interface NshRpcV043Methods {
	"workspace.readImageThumbnail": (
		input: WorkspaceReadImageThumbnailInput | string,
		cwd?: string,
	) => Promise<WorkspaceImageThumbnail>;
	"workspace.revealInFolder": (
		input: WorkspacePathInput | string,
		cwd?: string,
	) => Promise<WorkspaceRevealResult>;
	"workspace.copyImage": (
		input: WorkspacePathInput | string,
		cwd?: string,
	) => Promise<WorkspaceCopyImageResult>;
}
