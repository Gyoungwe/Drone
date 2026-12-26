import type {
	SlideExportNativeParams,
	SlideExportNativeResult,
	SlideInspectResult,
	SlideManageSlidesParams,
	SlideMutationResult,
	SlidePatchElementsParams,
	SlideRevisionDiffResult,
	SlideRevisionManifest,
	SlideRevisionSummary,
	SlideRollbackParams,
	SlideSetLockParams,
	SlideStaleDerivedKind,
} from "./types-slides-edit.ts";

export type SlideBindingMode = "project-bound" | "standalone";
export type SlideGenerationMode = "quick" | "guided";
export type SlideRuntimeGuardStatus = "ok" | "failed" | "missing" | "not_installed";
export type SlideActionKind = "export_pptx" | "visual_review" | "apply_template" | "regenerate_slide";

export interface SlideRuntimeToolProbe {
	readonly available: boolean;
	readonly version?: string;
	readonly path?: string;
}

export interface SlideRuntimeStatus {
	readonly installed: boolean;
	readonly skillDir: string;
	readonly skillVersion?: string;
	readonly installedCommit?: string | null;
	readonly latestCommit?: string | null;
	readonly updateAvailable: boolean;
	readonly guardStatus: SlideRuntimeGuardStatus;
	readonly guardMessage?: string;
	readonly venvReady: boolean;
	readonly agplClean: boolean;
	readonly uv: SlideRuntimeToolProbe;
	readonly libreOffice: SlideRuntimeToolProbe;
	readonly pdftoppm: SlideRuntimeToolProbe;
	readonly templatesDir: string;
}

export interface SlideTemplateInfo {
	readonly id: string;
	readonly name: string;
	readonly relativePath: string;
	readonly sizeBytes: number;
	readonly updatedAt: number;
}

export interface SlideDeckRecord {
	readonly id: string;
	readonly slug: string;
	readonly title: string;
	readonly bindingMode: SlideBindingMode;
	readonly workspaceCwd: string;
	readonly deckDir: string;
	readonly projectId?: string;
	readonly projectName?: string;
	readonly sessionId: string;
	readonly sourceSessionId?: string;
	readonly aspectRatio: "16:9" | "4:3";
	readonly generationMode: SlideGenerationMode;
	readonly templateId?: string;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly archived?: boolean;
}

export interface SlidePageSummary {
	readonly index: number;
	readonly id: string;
	readonly title: string;
	readonly stage: "final" | "draft";
	readonly svgRelativePath: string;
	readonly reviewPngRelativePath?: string;
	readonly noteRelativePath?: string;
	readonly hasNote: boolean;
	readonly updatedAt: number;
}

export interface SlidePptxFileSummary {
	readonly name: string;
	readonly relativePath: string;
	readonly sizeBytes: number;
	readonly updatedAt: number;
}

export interface SlideDeckSnapshot {
	readonly deck: SlideDeckRecord;
	readonly slides: readonly SlidePageSummary[];
	readonly pptxFiles: readonly SlidePptxFileSummary[];
	readonly hasDesignSpec: boolean;
	readonly revision: number;
	readonly headRevId?: string;
	readonly staleDerived?: readonly SlideStaleDerivedKind[];
}

export interface SlidePagePreviewResult {
	readonly deckId: string;
	readonly index: number;
	readonly svgRelativePath: string;
	readonly svgContent: string;
	readonly reviewPngAbsolutePath?: string;
	readonly noteContent: string;
	readonly noteSource: "file" | "total" | "none";
	readonly revision: number;
}

export interface SlideAssetRefInput {
	readonly kind: "project_file" | "literature" | "knowledge_note" | "template";
	readonly label: string;
	readonly pathOrId: string;
}

export interface CreateSlideDeckInput {
	readonly title: string;
	readonly prompt?: string;
	readonly bindingMode: SlideBindingMode;
	readonly projectId?: string;
	readonly projectCwd?: string;
	readonly customDir?: string;
	readonly sourceSessionId?: string;
	readonly reuseSourceSession?: boolean;
	readonly aspectRatio?: "16:9" | "4:3";
	readonly generationMode?: SlideGenerationMode;
	readonly templateId?: string;
	readonly assets?: readonly SlideAssetRefInput[];
}

export interface SlideDeckUpdatedEvent {
	readonly type: "slide_deck_updated";
	readonly deckId: string;
	readonly reason: "slides" | "notes" | "review" | "pptx" | "meta";
	readonly revision: number;
	readonly updatedAt: number;
}

export interface SlideRuntimeProgressEvent {
	readonly type: "slide_runtime_progress";
	readonly phase: "downloading" | "extracting" | "venv" | "verifying" | "ready" | "error";
	readonly percent: number;
	readonly message: string;
}

export interface SlideRuntimeInstallInput {
	readonly ref?: string;
}

export interface SlideImportTemplateInput {
	readonly sourcePath?: string;
}

export interface NshSlidesRpcMethods {
	"slides.getRuntimeStatus": () => Promise<SlideRuntimeStatus>;
	"slides.installRuntime": (input?: SlideRuntimeInstallInput) => Promise<SlideRuntimeStatus>;
	"slides.upgradeRuntime": (input?: SlideRuntimeInstallInput) => Promise<SlideRuntimeStatus>;
	"slides.listTemplates": () => Promise<SlideTemplateInfo[]>;
	"slides.importTemplate": (input?: SlideImportTemplateInput) => Promise<SlideTemplateInfo>;
	"slides.listDecks": (input?: {
		readonly projectCwd?: string;
		readonly includeArchived?: boolean;
	}) => Promise<SlideDeckRecord[]>;
	"slides.createDeck": (input: CreateSlideDeckInput) => Promise<{
		readonly deck: SlideDeckRecord;
		readonly initialPrompt?: string;
	}>;
	"slides.updateDeck": (input: {
		readonly deckId: string;
		readonly title?: string;
		readonly archived?: boolean;
		readonly templateId?: string;
	}) => Promise<SlideDeckRecord>;
	"slides.getDeckSnapshot": (input: {
		readonly deckId: string;
		readonly watch?: boolean;
	}) => Promise<SlideDeckSnapshot>;
	"slides.unwatchDeck": (input?: { readonly deckId?: string }) => Promise<{ readonly ok: true }>;
	"slides.readSlidePreview": (input: {
		readonly deckId: string;
		readonly index: number;
	}) => Promise<SlidePagePreviewResult>;
	"slides.readSlideThumbnail": (input: { readonly deckId: string; readonly index: number }) => Promise<{
		readonly dataUrl: string | null;
		readonly fallbackTitle: string;
	}>;
	"slides.saveSlideNote": (input: {
		readonly deckId: string;
		readonly index: number;
		readonly content: string;
	}) => Promise<{ readonly saved: true; readonly relativePath: string }>;
	"slides.openPptx": (input: {
		readonly deckId: string;
		readonly relativePath?: string;
		readonly revealOnly?: boolean;
	}) => Promise<{ readonly ok: true; readonly path: string }>;
	"slides.buildActionPrompt": (input: {
		readonly deckId: string;
		readonly action: SlideActionKind;
		readonly slideIndex?: number;
		readonly templateId?: string;
	}) => Promise<{ readonly prompt: string }>;
	"slides.inspectSlide": (input: {
		readonly deckId: string;
		readonly slideIndex: number;
	}) => Promise<SlideInspectResult>;
	"slides.listHistory": (input: {
		readonly deckId: string;
		readonly limit?: number;
		readonly slideId?: string;
	}) => Promise<{
		readonly headRevId: string;
		readonly undoCursorRevId: string;
		readonly canUndo: boolean;
		readonly canRedo: boolean;
		readonly revisions: readonly SlideRevisionSummary[];
		readonly userEditGuards: SlideRevisionManifest["userEditGuards"];
	}>;
	"slides.diffRevisions": (input: {
		readonly deckId: string;
		readonly fromRev: string;
		readonly toRev: string;
		readonly slideId?: string;
	}) => Promise<SlideRevisionDiffResult>;
	"slides.patchElements": (input: SlidePatchElementsParams) => Promise<SlideMutationResult>;
	"slides.manageSlides": (input: SlideManageSlidesParams) => Promise<SlideMutationResult>;
	"slides.undo": (input: {
		readonly deckId: string;
		readonly expectedHeadRev?: string;
	}) => Promise<SlideMutationResult>;
	"slides.redo": (input: {
		readonly deckId: string;
		readonly expectedHeadRev?: string;
	}) => Promise<SlideMutationResult>;
	"slides.rollback": (input: SlideRollbackParams) => Promise<SlideMutationResult>;
	"slides.checkpoint": (input: {
		readonly deckId: string;
		readonly label: string;
		readonly expectedHeadRev?: string;
		readonly actor?: "user" | "agent" | "system";
	}) => Promise<SlideMutationResult>;
	"slides.setSlideLock": (input: SlideSetLockParams) => Promise<{
		readonly deckId: string;
		readonly slideId: string;
		readonly locked: boolean;
	}>;
	"slides.exportPptx": (input: SlideExportNativeParams) => Promise<SlideExportNativeResult>;
}
