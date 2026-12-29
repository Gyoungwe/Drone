import type { UiNavRouteTarget, UiOverrideScope } from "./types-ui-overrides.ts";

export type UiSpecPrimitiveType =
	| "Stack"
	| "Grid"
	| "Card"
	| "Text"
	| "Metric"
	| "Badge"
	| "Table"
	| "BarRow"
	| "KeyValue"
	| "Divider"
	| "Tabs"
	| "Button"
	| "EmptyState"
	| "CodeBlock"
	| "Link";
export type UiSpecActionKind =
	| "send_prompt"
	| "open_route"
	| "open_file"
	| "run_skill"
	| "copy_text"
	| "toggle_state";
export type UiSpecMountSlot = "inline" | "inspector" | "dock" | "home";
export type UiSpecGap = "xs" | "sm" | "md" | "lg";
export type UiSpecTone = "neutral" | "ok" | "idle" | "working" | "warn" | "err";
export type UiSpecMetricTone = "neutral" | "ok" | "warn" | "err";
export type UiSpecStateValue = string | number | boolean;

export type UiSpecAction =
	| { readonly kind: "send_prompt"; readonly prompt: string; readonly autoSend?: boolean }
	| { readonly kind: "open_route"; readonly route: UiNavRouteTarget }
	| { readonly kind: "open_file"; readonly path: string }
	| { readonly kind: "run_skill"; readonly skillSlug: string; readonly args?: string }
	| { readonly kind: "copy_text"; readonly text: string }
	| { readonly kind: "toggle_state"; readonly key: string; readonly value?: UiSpecStateValue };

export interface UiSpecTableColumn {
	readonly key: string;
	readonly label: string;
	readonly align?: "left" | "center" | "right";
	readonly numeric?: boolean;
}
export interface UiSpecKeyValueItem {
	readonly key: string;
	readonly value: string;
	readonly mono?: boolean;
	readonly tone?: UiSpecMetricTone;
}
export interface UiSpecTabItem {
	readonly id: string;
	readonly label: string;
	readonly elementId?: string;
}

export type UiSpecElement =
	| {
			readonly type: "Stack";
			readonly props?: {
				readonly direction?: "row" | "column";
				readonly gap?: UiSpecGap;
				readonly align?: "start" | "center" | "end" | "stretch";
				readonly justify?: "start" | "center" | "end" | "between";
				readonly wrap?: boolean;
			};
			readonly children?: readonly string[];
	  }
	| {
			readonly type: "Grid";
			readonly props?: { readonly columns?: 1 | 2 | 3 | 4; readonly gap?: UiSpecGap };
			readonly children?: readonly string[];
	  }
	| {
			readonly type: "Card";
			readonly props?: {
				readonly title?: string;
				readonly subtitle?: string;
				readonly density?: "compact" | "normal";
				readonly tone?: "default" | "muted" | "accent";
			};
			readonly children?: readonly string[];
	  }
	| {
			readonly type: "Text";
			readonly props: {
				readonly content: string;
				readonly variant?: "heading" | "subheading" | "body" | "muted" | "mono";
				readonly maxLines?: number;
			};
	  }
	| {
			readonly type: "Metric";
			readonly props: {
				readonly label: string;
				readonly value: string;
				readonly unit?: string;
				readonly delta?: string;
				readonly tone?: UiSpecMetricTone;
			};
	  }
	| { readonly type: "Badge"; readonly props: { readonly label: string; readonly tone?: UiSpecTone } }
	| {
			readonly type: "Table";
			readonly props: {
				readonly columns: readonly UiSpecTableColumn[];
				readonly rows: readonly Readonly<Record<string, UiSpecStateValue>>[];
				readonly caption?: string;
				readonly compact?: boolean;
			};
	  }
	| {
			readonly type: "BarRow";
			readonly props: {
				readonly label: string;
				readonly value: number;
				readonly max?: number;
				readonly displayValue?: string;
				readonly tone?: UiSpecMetricTone;
			};
	  }
	| {
			readonly type: "KeyValue";
			readonly props: {
				readonly items: readonly UiSpecKeyValueItem[];
				readonly layout?: "horizontal" | "stacked";
			};
	  }
	| { readonly type: "Divider"; readonly props?: { readonly label?: string } }
	| {
			readonly type: "Tabs";
			readonly props: {
				readonly tabs: readonly UiSpecTabItem[];
				readonly bindStateKey?: string;
				readonly defaultTab?: string;
			};
	  }
	| {
			readonly type: "Button";
			readonly props: {
				readonly label: string;
				readonly variant?: "primary" | "secondary" | "ghost" | "destructive";
				readonly size?: "xs" | "sm" | "md";
				readonly icon?: string;
				readonly actionId: string;
				readonly disabledWhenStateKey?: string;
			};
	  }
	| {
			readonly type: "EmptyState";
			readonly props: {
				readonly title: string;
				readonly hint?: string;
				readonly icon?: string;
				readonly actionId?: string;
				readonly actionLabel?: string;
			};
	  }
	| {
			readonly type: "CodeBlock";
			readonly props: {
				readonly code: string;
				readonly language?: string;
				readonly caption?: string;
				readonly copyable?: boolean;
			};
	  }
	| {
			readonly type: "Link";
			readonly props: { readonly label: string; readonly href: string; readonly external?: boolean };
	  };

export interface UiSpecMetadata {
	readonly author?: string;
	readonly tags?: readonly string[];
	readonly requiredSkills?: readonly string[];
	readonly templateId?: string;
}
export interface UiSpecV1 {
	readonly schemaVersion: 1;
	readonly id: string;
	readonly title: string;
	readonly description?: string;
	readonly mounts: readonly UiSpecMountSlot[];
	readonly root: string;
	readonly state?: Readonly<Record<string, UiSpecStateValue>>;
	readonly elements: Readonly<Record<string, UiSpecElement>>;
	readonly actions?: Readonly<Record<string, UiSpecAction>>;
	readonly metadata?: UiSpecMetadata;
}

export type UiViewsStatus = "ok" | "default" | "tampered" | "safe_mode";
export interface UiViewsHistoryEntry {
	readonly id: string;
	readonly scope: UiOverrideScope;
	readonly timestamp: string;
	readonly summary: string;
}
export interface UiViewRecord {
	readonly spec: UiSpecV1;
	readonly scope: UiOverrideScope | "builtin";
	readonly builtin: boolean;
}
export interface UiViewsListResult {
	readonly views: readonly UiViewRecord[];
	readonly templates: readonly UiSpecV1[];
	readonly status: UiViewsStatus;
	readonly tamperReason?: string;
	readonly history: readonly UiViewsHistoryEntry[];
	readonly safeMode: boolean;
	readonly projectTrusted: boolean;
	readonly projectCwd: string | null;
}
export interface UiViewGetResult {
	readonly view: UiViewRecord | null;
	readonly safeMode: boolean;
	readonly status: UiViewsStatus;
}
export interface UiViewRedactionReport {
	readonly redactedCount: number;
	readonly kinds: readonly string[];
}
export interface UiViewShareBundleV1 {
	readonly format: "drone-view";
	readonly bundleVersion: 1;
	readonly exportedAt: string;
	readonly spec: UiSpecV1;
	readonly redactionReport: UiViewRedactionReport;
}
export interface UiViewExportResult {
	readonly bundle: UiViewShareBundleV1;
	readonly json: string;
	readonly redactionReport: UiViewRedactionReport;
}
export interface UiViewActionRiskSummary {
	readonly id: string;
	readonly kind: UiSpecActionKind;
	readonly targetSummary: string;
	readonly risk: "low" | "medium";
}
export interface UiViewImportRiskSummary {
	readonly mounts: readonly UiSpecMountSlot[];
	readonly elementCount: number;
	readonly maxDepth: number;
	readonly primitiveTypes: readonly UiSpecPrimitiveType[];
	readonly actions: readonly UiViewActionRiskSummary[];
	readonly externalLinks: readonly string[];
	readonly requiredSkills: readonly string[];
	readonly warnings: readonly string[];
}
export interface UiViewImportPreviewResult {
	readonly spec: UiSpecV1;
	readonly previewHash: string;
	readonly riskSummary: UiViewImportRiskSummary;
}
export interface UiViewsListParams {
	readonly cwd?: string;
	readonly mount?: UiSpecMountSlot;
}
export interface UiViewGetParams {
	readonly id: string;
	readonly cwd?: string;
	readonly includeBuiltin?: boolean;
}
export interface UiViewSaveParams {
	readonly scope: UiOverrideScope;
	readonly cwd?: string;
	readonly spec: UiSpecV1;
	readonly summary?: string;
}
export interface UiViewDeleteParams {
	readonly scope: UiOverrideScope;
	readonly cwd?: string;
	readonly id: string;
	readonly summary?: string;
}
export interface UiViewRollbackParams {
	readonly scope: UiOverrideScope;
	readonly cwd?: string;
	readonly snapshotId: string;
}
export interface UiViewExportParams {
	readonly id: string;
	readonly cwd?: string;
}
export interface UiViewPreviewImportParams {
	readonly bundle: string | Record<string, unknown>;
}
export interface UiViewApplyImportParams {
	readonly scope: UiOverrideScope;
	readonly cwd?: string;
	readonly bundle: string | Record<string, unknown>;
	readonly expectedHash?: string;
	readonly summary?: string;
}
export interface UiCustomizationUpdatedEvent {
	readonly type: "ui_customization_updated";
	readonly target: "overrides" | "views";
	readonly scope: UiOverrideScope;
	readonly viewId?: string;
	readonly action: "save" | "delete" | "rollback" | "import" | "reset";
	readonly updatedAt: number;
}
export interface NshUiViewsRpcMethods {
	"uiViews.list": (params?: UiViewsListParams) => Promise<UiViewsListResult>;
	"uiViews.get": (params: UiViewGetParams) => Promise<UiViewGetResult>;
	"uiViews.save": (params: UiViewSaveParams) => Promise<UiViewsListResult>;
	"uiViews.delete": (params: UiViewDeleteParams) => Promise<UiViewsListResult>;
	"uiViews.rollback": (params: UiViewRollbackParams) => Promise<UiViewsListResult>;
	"uiViews.exportBundle": (params: UiViewExportParams) => Promise<UiViewExportResult>;
	"uiViews.previewImport": (params: UiViewPreviewImportParams) => Promise<UiViewImportPreviewResult>;
	"uiViews.applyImport": (params: UiViewApplyImportParams) => Promise<UiViewsListResult>;
}
