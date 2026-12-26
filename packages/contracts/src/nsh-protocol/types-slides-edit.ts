export type SlideRevisionActor = "user" | "agent" | "system";

export type SlideRevisionSource =
	| "baseline"
	| "canvas_edit"
	| "notes_edit"
	| "slide_reorder"
	| "slide_manage"
	| "agent_tool"
	| "ppt_master_external"
	| "checkpoint"
	| "rollback";

export type SlideStaleDerivedKind = "svg_final" | "review" | "pptx";

export interface SlideRevisionSummary {
	readonly revId: string;
	readonly parentRevId: string | null;
	readonly actor: SlideRevisionActor;
	readonly source: SlideRevisionSource;
	readonly summary: string;
	readonly touchedSlides: readonly string[];
	readonly touchedElements?: readonly string[];
	readonly baseRevision?: string;
	readonly checkpointLabel?: string;
	readonly createdAt: number;
}

export interface SlideUserEditGuard {
	readonly lastUserRevId: string;
	readonly lastUserAt: number;
	readonly touchedElements: readonly string[];
	readonly summary: string;
	readonly lockedByUser?: boolean;
}

export interface SlideRevisionManifest {
	readonly version: 1;
	readonly headRevId: string;
	readonly undoCursorRevId: string;
	readonly redoStack: readonly string[];
	readonly nextSeq: number;
	readonly activeSource: "svg_output";
	readonly staleDerived: readonly SlideStaleDerivedKind[];
	readonly userEditGuards: Readonly<Record<string, SlideUserEditGuard>>;
	readonly revisions: readonly SlideRevisionSummary[];
}

export interface SlideElementDiff {
	readonly id: string;
	readonly change: "added" | "removed" | "text" | "geometry" | "style" | "native_payload";
	readonly before?: string;
	readonly after?: string;
}

export interface SlidePageDiff {
	readonly slideId: string;
	readonly elementDiffs: readonly SlideElementDiff[];
	readonly notesChanged: boolean;
}

export interface SlideRevisionDiffResult {
	readonly fromRev: string;
	readonly toRev: string;
	readonly addedSlides: readonly string[];
	readonly removedSlides: readonly string[];
	readonly changedSlides: readonly SlidePageDiff[];
}

export type SlidePptxTier = 1 | 2 | 3;

export interface SlideBbox {
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
}

export type SlideElementKind =
	| "text"
	| "shape"
	| "image"
	| "connector"
	| "table"
	| "chart"
	| "formula"
	| "group"
	| "path";

export type SlideNativePayloadKind = "table" | "chart" | "formula";

export type SlideSemanticRole =
	| "header"
	| "footer"
	| "page-number"
	| "logo"
	| "background"
	| "chrome"
	| "decoration"
	| "watermark";

export interface SlideInspectedElement {
	readonly id: string;
	readonly tag: string;
	readonly kind: SlideElementKind;
	readonly pptxTier: SlidePptxTier;
	readonly bbox: SlideBbox;
	readonly nodeIndexPath: string;
	readonly text?: string;
	readonly fill?: string;
	readonly stroke?: string;
	readonly strokeWidth?: number;
	readonly opacity?: number;
	readonly fontSize?: number;
	readonly fontFamily?: string;
	readonly fontWeight?: string;
	readonly textAnchor?: string;
	readonly semanticRole?: SlideSemanticRole;
	readonly nativePayloadKind?: SlideNativePayloadKind;
	readonly nativePayloadSummary?: string;
	readonly lastEditedBy?: SlideRevisionActor;
}

export interface SlideInspectResult {
	readonly deckId: string;
	readonly headRevId: string;
	readonly slideIndex: number;
	readonly slideId: string;
	readonly svgRelativePath: string;
	readonly pageRole?: string;
	readonly viewBox: SlideBbox;
	readonly notePreview: string;
	readonly userEditGuard?: SlideUserEditGuard;
	readonly elements: readonly SlideInspectedElement[];
}

export interface SlideTextRun {
	readonly text: string;
	readonly bold?: boolean;
	readonly italic?: boolean;
	readonly fill?: string;
	readonly fontSize?: number;
}

export interface SlideElementStyle {
	readonly fill?: string;
	readonly stroke?: string;
	readonly strokeWidth?: number;
	readonly opacity?: number;
	readonly fontSize?: number;
	readonly fontFamily?: string;
	readonly fontWeight?: string;
	readonly textAnchor?: "start" | "middle" | "end";
	readonly rx?: number;
}

export type SlideInsertKind = "text" | "shape" | "image" | "connector" | "table" | "chart" | "formula";

export type SlideElementOp =
	| {
			readonly op: "update_text";
			readonly elementId: string;
			readonly text: string;
			readonly runs?: readonly SlideTextRun[];
	  }
	| {
			readonly op: "transform";
			readonly elementId: string;
			readonly x?: number;
			readonly y?: number;
			readonly width?: number;
			readonly height?: number;
			readonly dx?: number;
			readonly dy?: number;
			readonly rotate?: number;
	  }
	| {
			readonly op: "update_style";
			readonly elementId: string;
			readonly fill?: string;
			readonly stroke?: string;
			readonly strokeWidth?: number;
			readonly opacity?: number;
			readonly fontSize?: number;
			readonly fontFamily?: string;
			readonly fontWeight?: string;
			readonly textAnchor?: "start" | "middle" | "end";
			readonly rx?: number;
	  }
	| {
			readonly op: "delete";
			readonly elementId: string;
	  }
	| {
			readonly op: "insert";
			readonly kind: SlideInsertKind;
			readonly elementId?: string;
			readonly bbox: SlideBbox;
			readonly props?: Readonly<Record<string, unknown>>;
			readonly nativeJson?: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly op: "update_native_payload";
			readonly elementId: string;
			readonly kind: SlideNativePayloadKind;
			readonly nativeJson: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly op: "set_semantic_role";
			readonly elementId: string;
			readonly role: SlideSemanticRole | null;
	  };

export type SlideManageOp =
	| { readonly op: "reorder"; readonly order: readonly string[] }
	| { readonly op: "duplicate"; readonly slideIndex: number }
	| { readonly op: "delete"; readonly slideIndex: number }
	| {
			readonly op: "insert_blank";
			readonly insertAfter?: number;
			readonly title?: string;
			readonly pageRole?: "cover" | "toc" | "section" | "content" | "ending";
	  };

export interface SlideExportNativeParams {
	readonly deckId: string;
	readonly mode?: "native" | "roundtrip";
	readonly nativeChartsAndTables?: boolean;
	readonly pptxStructure?: "flat" | "structured";
	readonly outputName?: string;
}

export interface SlideExportNativeResult {
	readonly ok: true;
	readonly outputPath: string;
	readonly relativePath: string;
	readonly fileSizeBytes: number;
	readonly mode: "native" | "roundtrip";
	readonly nativeObjects: {
		readonly tables: number;
		readonly charts: number;
		readonly formulas: number;
	};
	readonly warnings: readonly string[];
	readonly durationMs: number;
}

export interface SlideMutationResult {
	readonly deckId: string;
	readonly headRevId: string;
	readonly revision: SlideRevisionSummary;
	readonly warnings?: readonly string[];
	readonly svgContent?: string;
	readonly slideIndex?: number;
	readonly slideId?: string;
}

export interface SlidePatchElementsParams {
	readonly deckId: string;
	readonly slideIndex: number;
	readonly ops: readonly SlideElementOp[];
	readonly expectedHeadRev?: string;
	readonly acknowledgeUserEditRev?: string;
	readonly summary?: string;
	readonly actor?: SlideRevisionActor;
	readonly source?: SlideRevisionSource;
}

export interface SlideManageSlidesParams {
	readonly deckId: string;
	readonly action: SlideManageOp;
	readonly expectedHeadRev?: string;
	readonly acknowledgeUserEditRev?: string;
	readonly summary?: string;
	readonly actor?: SlideRevisionActor;
}

export interface SlideRollbackParams {
	readonly deckId: string;
	readonly targetRev: string;
	readonly scope: "deck" | "slide";
	readonly slideIndex?: number;
	readonly expectedHeadRev?: string;
	readonly acknowledgeUserEditRev?: string;
	readonly summary?: string;
	readonly actor?: SlideRevisionActor;
}

export interface SlideSetLockParams {
	readonly deckId: string;
	readonly slideIndex: number;
	readonly locked: boolean;
}
