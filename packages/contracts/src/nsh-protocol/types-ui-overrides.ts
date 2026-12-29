export type UiOverrideScope = "global" | "project";
export type UiThemePreset = "warm-alabaster" | "light-glass";
export type UiAccentPalette = "pine" | "terracotta" | "slate-sage" | "ochre-ink";
export type UiFontSize = 13 | 14 | 15 | 16;
export type UiReadingLineHeight = "compact" | "standard" | "relaxed";
export type UiTableDensity = "compact" | "normal";
export type UiHideableSidebarRoute = "slides" | "squadron" | "resources" | "projects";
export type UiSidebarRoute =
	| "home"
	| "projects"
	| "knowledge"
	| "literature"
	| "slides"
	| "squadron"
	| "resources";
export type UiNavRouteTarget = UiSidebarRoute | "settings";
export type UiHideableInspectorTab = "swarm" | "links" | "files" | "compute" | "ledger";
export type UiBuiltinDockPreset = "focus" | "paper-reading" | "pipeline-ops" | "lab-studio";
export type UiOverridesStatus = "ok" | "default" | "tampered" | "safe_mode";
export type UiSafeModeReason = "cli_flag" | "env_var" | "none";

export interface DockCustomPreset {
	readonly id: string;
	readonly name: string;
	readonly description?: string;
	readonly panels: readonly string[];
	readonly splitDirection?: "horizontal" | "vertical";
	readonly inspectorVisible?: boolean;
	readonly sidebarVisible?: boolean;
}

export type HomeShortcutCardAction =
	| { readonly kind: "open_route"; readonly route: UiNavRouteTarget }
	| { readonly kind: "open_custom_view"; readonly viewId: string }
	| { readonly kind: "run_skill"; readonly skillSlug: string }
	| { readonly kind: "prefill_prompt"; readonly prompt: string };

export interface HomeShortcutCard {
	readonly id: string;
	readonly title: string;
	readonly subtitle?: string;
	readonly icon?: string;
	readonly action: HomeShortcutCardAction;
}

export interface UiSidebarOverrides {
	readonly hiddenRoutes?: readonly UiHideableSidebarRoute[];
	readonly routeOrder?: readonly string[];
}

export interface UiInspectorOverrides {
	readonly hiddenTabs?: readonly UiHideableInspectorTab[];
	readonly overviewSectionOrder?: readonly string[];
	readonly defaultCollapsedSections?: readonly string[];
}

export interface UiDockOverrides {
	readonly activePreset?: UiBuiltinDockPreset | string;
	readonly customPresets?: readonly DockCustomPreset[];
}

export interface UiOverridesV1 {
	readonly schemaVersion: 1;
	readonly themePreset?: UiThemePreset;
	readonly accentPalette?: UiAccentPalette;
	readonly fontSize?: UiFontSize;
	readonly readingLineHeight?: UiReadingLineHeight;
	readonly tableDensity?: UiTableDensity;
	readonly sidebar?: UiSidebarOverrides;
	readonly inspector?: UiInspectorOverrides;
	readonly dock?: UiDockOverrides;
	readonly homeCards?: readonly HomeShortcutCard[];
}

export interface UiOverridesEffective {
	readonly schemaVersion: 1;
	readonly themePreset: UiThemePreset;
	readonly accentPalette: UiAccentPalette;
	readonly fontSize: UiFontSize;
	readonly readingLineHeight: UiReadingLineHeight;
	readonly tableDensity: UiTableDensity;
	readonly sidebar: {
		readonly hiddenRoutes: readonly UiHideableSidebarRoute[];
		readonly routeOrder: readonly UiSidebarRoute[];
	};
	readonly inspector: {
		readonly hiddenTabs: readonly UiHideableInspectorTab[];
		readonly overviewSectionOrder: readonly string[];
		readonly defaultCollapsedSections: readonly string[];
	};
	readonly dock: {
		readonly activePreset: string;
		readonly customPresets: readonly DockCustomPreset[];
	};
	readonly homeCards: readonly HomeShortcutCard[];
}

export interface UiSafeModeStatus {
	readonly active: boolean;
	readonly reason: UiSafeModeReason;
}

export interface UiOverridesHistoryEntry {
	readonly id: string;
	readonly scope: UiOverrideScope;
	readonly timestamp: string;
	readonly summary: string;
}

export interface UiOverridesSnapshot {
	readonly effective: UiOverridesEffective;
	readonly global: UiOverridesV1 | null;
	readonly project: UiOverridesV1 | null;
	readonly status: UiOverridesStatus;
	readonly tamperReason?: string;
	readonly history: readonly UiOverridesHistoryEntry[];
	readonly clampWarnings: readonly string[];
	readonly safeMode: boolean;
	readonly projectTrusted: boolean;
	readonly projectCwd: string | null;
}

export interface UiOverridesGetParams {
	readonly cwd?: string;
}
export interface UiOverridesSaveParams {
	readonly scope: UiOverrideScope;
	readonly cwd?: string;
	readonly data: UiOverridesV1;
	readonly summary?: string;
}
export interface UiOverridesResetParams {
	readonly scope: UiOverrideScope;
	readonly cwd?: string;
}
export interface UiOverridesRollbackParams {
	readonly scope: UiOverrideScope;
	readonly cwd?: string;
	readonly snapshotId: string;
}

export interface NshUiOverridesRpcMethods {
	"uiOverrides.get": (params?: UiOverridesGetParams) => Promise<UiOverridesSnapshot>;
	"uiOverrides.save": (params: UiOverridesSaveParams) => Promise<UiOverridesSnapshot>;
	"uiOverrides.reset": (params: UiOverridesResetParams) => Promise<UiOverridesSnapshot>;
	"uiOverrides.rollback": (params: UiOverridesRollbackParams) => Promise<UiOverridesSnapshot>;
	"uiOverrides.safeModeStatus": () => Promise<UiSafeModeStatus>;
}
