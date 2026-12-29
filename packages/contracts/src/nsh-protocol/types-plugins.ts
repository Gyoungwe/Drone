import type {
	AccountSummaryDto,
	GrantSummaryDto,
	PluginAuthMethod,
	PluginLocalizedText,
	PluginPermissionRuleDto,
	PluginSecretDelivery,
} from "./types-plugin-accounts.ts";

export type PluginSourceKind = "builtin_pack" | "github" | "local_dir";
export type PluginScope = "global" | "project";
export type PluginAccountStatus = "not_required" | "ready" | "missing" | "paused_drift" | "expired";
export type PluginHealthStatus = "healthy" | "degraded" | "stopped" | "error";
export type PluginViewerKind = "citations" | "dataset" | (string & {});
export type PluginSidecarState = "idle" | "starting" | "running" | "failed" | "stopped";

export interface PluginCommandDto {
	readonly name: string;
	readonly task: PluginLocalizedText;
	readonly description?: PluginLocalizedText;
	readonly skillIds?: readonly string[];
	readonly requiresProvider?: string;
}

export interface PluginProviderRequirementDto {
	readonly provider: string;
	readonly displayName?: PluginLocalizedText;
	readonly domains: readonly string[];
	readonly method: PluginAuthMethod;
	readonly delivery: PluginSecretDelivery;
	readonly envKeys: readonly string[];
	readonly required: boolean;
	readonly tokenFallback?: "pat" | "integration_token";
	readonly keyGuideUrl?: string;
	readonly privacyNote?: string;
}

export interface PluginPromptDto {
	readonly text: PluginLocalizedText;
	readonly viewId?: PluginViewerKind;
}

export interface PluginSkillItemDto {
	readonly id: string;
	readonly name: string;
	readonly nameEn?: string;
	readonly enabled: boolean;
	readonly hasScripts: boolean;
	readonly description?: string;
	readonly descriptionEn?: string;
	readonly summary?: string;
	readonly license?: string;
	readonly readableDoc: boolean;
	readonly ownerCount?: number;
}

export interface PluginMcpServerDto {
	readonly id: string;
	readonly transport: "stdio" | "streamable-http" | "https";
	readonly exposure: "deferred" | "codemode";
	readonly state: "idle" | "running" | "error";
	readonly provider?: string;
	readonly url?: string;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly toolCount: number;
	readonly toolsLoaded: boolean;
	readonly tools?: readonly string[];
	readonly error?: string;
}

export interface PluginUiViewDto {
	readonly id: PluginViewerKind;
	readonly name: string;
	readonly ownerPluginKey: string;
	readonly state: PluginSidecarState;
	readonly compatible: boolean;
	readonly unavailableReason?: string;
	readonly panelKey?: string;
}

export interface PluginAvailabilityDto {
	readonly installed: boolean;
	readonly enabledInProject: boolean;
	readonly accountStatus: PluginAccountStatus;
	readonly health: PluginHealthStatus;
	readonly unavailableReasons?: readonly string[];
}

export interface PluginBaseMeta {
	readonly pluginKey: string;
	readonly sourceKey: string;
	readonly name: PluginLocalizedText;
	readonly category: PluginLocalizedText;
	readonly description: PluginLocalizedText;
	readonly version: string;
	readonly license: string;
}

export interface PluginCatalogPackDto extends PluginBaseMeta {
	readonly packId: string;
	readonly iconIndex: number;
	readonly sourcesSummary: string;
	readonly sourceDisplay?: string;
	readonly prompts: readonly PluginLocalizedText[];
	readonly promptItems?: readonly PluginPromptDto[];
	readonly commands: readonly PluginCommandDto[];
	readonly skillCount: number;
	readonly mcpCount: number;
	readonly viewCount: number;
	readonly requiresAccount: boolean;
	readonly installed: boolean;
	readonly installId?: string;
}

export interface PluginInstalledSummaryDto extends PluginBaseMeta {
	readonly installId: string;
	readonly sourceKind: PluginSourceKind;
	readonly revision: string;
	readonly scope: PluginScope;
	readonly enabled: boolean;
	readonly installedAt: string;
	readonly updatedAt: string;
	readonly availability: PluginAvailabilityDto;
	readonly skillCount: number;
	readonly mcpCount: number;
	readonly viewCount: number;
}

export interface PluginDetailDto extends PluginBaseMeta {
	readonly installId?: string;
	readonly revision?: string;
	readonly sourcesSummary: string;
	readonly sourceDisplay?: string;
	readonly availability: PluginAvailabilityDto;
	readonly prompts: readonly PluginLocalizedText[];
	readonly promptItems?: readonly PluginPromptDto[];
	readonly commands: readonly PluginCommandDto[];
	readonly providers: readonly PluginProviderRequirementDto[];
	readonly accounts: readonly AccountSummaryDto[];
	readonly grants: readonly GrantSummaryDto[];
	readonly skills: readonly PluginSkillItemDto[];
	readonly mcpServers: readonly PluginMcpServerDto[];
	readonly permissions: readonly PluginPermissionRuleDto[];
	readonly permissionsMtimeMs?: number;
	readonly views: readonly PluginUiViewDto[];
}

export interface PluginPreviewRiskDto {
	readonly severity: "block" | "warn" | "info";
	readonly code: string;
	readonly path?: string;
	readonly message: string;
}

export interface PluginPreviewDiffDto {
	readonly previousRevision?: string;
	readonly nextRevision: string;
	readonly addedSkills: readonly string[];
	readonly removedSkills: readonly string[];
	readonly addedDomains: readonly string[];
	readonly removedDomains: readonly string[];
}

export interface PluginPreviewResult {
	readonly previewDigest: string;
	readonly sourceKind: PluginSourceKind;
	readonly sourceKey: string;
	readonly pluginKey: string;
	readonly name: PluginLocalizedText;
	readonly version: string;
	readonly license: string;
	readonly blocked: boolean;
	readonly domains: readonly string[];
	readonly executableFiles: readonly string[];
	readonly writePermissions: readonly string[];
	readonly risks: readonly PluginPreviewRiskDto[];
	readonly prompts: readonly PluginLocalizedText[];
	readonly commands: readonly PluginCommandDto[];
	readonly skillIds: readonly string[];
	readonly mcpServerIds: readonly string[];
	readonly viewIds: readonly string[];
	readonly diff?: PluginPreviewDiffDto;
	readonly subPackages?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

export type PluginsCatalogInput = {
	readonly category?: string;
	readonly query?: string;
	readonly requiresAccount?: boolean;
	readonly hasViews?: boolean;
	readonly refresh?: boolean;
};
export type PluginsCatalogResult = {
	readonly catalogRevision: string;
	readonly packs: readonly PluginCatalogPackDto[];
};
export type PluginsListInput = { readonly cwd?: string; readonly includeDisabled?: boolean };
export type PluginsListResult = {
	readonly revision: number;
	readonly items: readonly PluginInstalledSummaryDto[];
	readonly looseComponentCount: number;
	readonly summary: {
		readonly total: number;
		readonly ready: number;
		readonly needsAttention: number;
		readonly disabled: number;
	};
};
export type PluginsGetDetailInput = {
	readonly pluginKey?: string;
	readonly installId?: string;
	readonly cwd?: string;
	readonly includeMcpTools?: boolean;
};
export type PluginsPreviewInput = {
	readonly source: string;
	readonly subPackage?: string;
	readonly scope?: PluginScope;
	readonly projectCwd?: string;
	readonly targetCommit?: string;
};
export type PluginsInstallInput = PluginsPreviewInput & { readonly previewDigest: string };
export type PluginsUpdateInput = {
	readonly installId: string;
	readonly previewDigest: string;
	readonly source?: string;
	readonly targetCommit?: string;
};
export type PluginsCheckUpdatesInput = {
	readonly force?: boolean;
	readonly installId?: string;
};
export interface PluginUpdateCheckItemDto {
	readonly installId: string;
	readonly pluginKey: string;
	readonly repo: string;
	readonly currentCommit: string | null;
	readonly latestCommit: string | null;
	readonly updateAvailable: boolean;
	readonly commitMessage?: string;
	readonly error?: string;
}
export type PluginsCheckUpdatesResult = {
	readonly checkedAt: string;
	readonly rateLimited?: boolean;
	readonly items: readonly PluginUpdateCheckItemDto[];
};
export type PluginsRemoveInput = { readonly installId: string; readonly removeUserArtifacts?: boolean };
export type PluginsToggleInput = {
	readonly installId: string;
	readonly enabled: boolean;
	readonly cwd?: string;
	readonly skillId?: string;
};
export type PluginsReadSkillDocInput = {
	readonly pluginKey: string;
	readonly skillId: string;
	readonly maxBytes?: number;
};
export type PluginsOpenSidecarInput = {
	readonly pluginKey: string;
	readonly viewId: PluginViewerKind;
	readonly cwd?: string;
	readonly sessionId?: string;
	readonly themeMode?: "warm" | "glass";
};
export type PluginsStopSidecarInput = {
	readonly instanceId?: string;
	readonly pluginKey?: string;
	readonly viewId?: PluginViewerKind;
};
export type PluginsSidecarActionInput = {
	readonly instanceId: string;
	readonly action: string;
	readonly payload?: Readonly<Record<string, unknown>>;
	readonly expectedRevision?: number;
};
export type PluginsSidecarActionResult = {
	readonly ok: boolean;
	readonly revision?: number;
	readonly data?: unknown;
	readonly error?: string;
};
export type PluginsExportSidecarDatasetFormat = "xlsx" | "csv";
export type PluginsExportSidecarDatasetInput = {
	readonly instanceId: string;
	readonly format: PluginsExportSidecarDatasetFormat;
	readonly filename?: string;
	readonly outputPath?: string;
};
export type PluginsExportSidecarDatasetResult = {
	readonly ok: true;
	readonly revision: number;
	readonly format: PluginsExportSidecarDatasetFormat;
	readonly savedPath: string;
	readonly filename: string;
	readonly bytes: number;
	readonly truncated: boolean;
	readonly truncationNote?: string;
};
export type PluginsInstallResult = {
	readonly ok: true;
	readonly installId: string;
	readonly pluginKey: string;
	readonly revision: string;
	readonly registryRevision: number;
	readonly summary: PluginInstalledSummaryDto;
	readonly previousCommit?: string;
	readonly newCommit?: string;
	readonly driftedGrantsFrozen?: number;
};
export type PluginsRemoveResult = {
	readonly ok: true;
	readonly installId: string;
	readonly removedComponents: readonly string[];
	readonly retainedSharedComponents: readonly string[];
	readonly registryRevision: number;
};
export type PluginsToggleResult = {
	readonly ok: true;
	readonly installId: string;
	readonly enabled: boolean;
	readonly registryRevision: number;
};
export type PluginsReadSkillDocResult = {
	readonly pluginKey: string;
	readonly skillId: string;
	readonly content: string;
	readonly truncated: boolean;
	readonly totalBytes: number;
};
export type PluginsSidecarStatusDto = {
	readonly instanceId: string;
	readonly pluginKey: string;
	readonly viewId: PluginViewerKind;
	readonly panelKey: string;
	readonly sessionId?: string;
	readonly state: PluginSidecarState;
	readonly url?: string;
	readonly bootstrapTicket?: string;
	readonly csrfToken?: string;
	readonly error?: string;
};
export type PluginRpcScopeRef = {
	readonly scope: PluginScope;
	readonly revision: number;
	readonly installId?: string;
};
export type PluginsChangedEvent = PluginRpcScopeRef & {
	readonly type: "plugins.changed";
	readonly pluginKey?: string;
	readonly status?: "installed" | "updated" | "removed" | "toggled";
};
export type SidecarStatusChangedEvent = PluginRpcScopeRef & {
	readonly type: "sidecar.statusChanged";
	readonly instanceId: string;
	readonly viewId: PluginViewerKind;
	readonly status: PluginSidecarState;
	readonly sessionId?: string;
	readonly pluginKey?: string;
};
export interface LocalAgPluginSummaryDto {
	readonly pluginId: string;
	readonly name: string;
	readonly displayName: string;
	readonly description: string;
	readonly version: string;
	readonly license: string;
	readonly skillCount: number;
	readonly mcpCount: number;
	readonly sidecarCount: number;
	readonly dirPath: string;
	readonly alreadyImported: boolean;
}
export type PluginsDiscoverLocalAgResult = {
	readonly pluginsDir: string;
	readonly items: readonly LocalAgPluginSummaryDto[];
};
export interface NshPluginsRpcMethods {
	"plugins.catalog": (input?: PluginsCatalogInput) => Promise<PluginsCatalogResult>;
	"plugins.discoverLocalAntigravity": () => Promise<PluginsDiscoverLocalAgResult>;
	"plugins.list": (input?: PluginsListInput) => Promise<PluginsListResult>;
	"plugins.getDetail": (input: PluginsGetDetailInput) => Promise<PluginDetailDto>;
	"plugins.preview": (input: PluginsPreviewInput) => Promise<PluginPreviewResult>;
	"plugins.install": (input: PluginsInstallInput) => Promise<PluginsInstallResult>;
	"plugins.checkUpdates": (input?: PluginsCheckUpdatesInput) => Promise<PluginsCheckUpdatesResult>;
	"plugins.update": (input: PluginsUpdateInput) => Promise<PluginsInstallResult>;
	"plugins.remove": (input: PluginsRemoveInput) => Promise<PluginsRemoveResult>;
	"plugins.toggle": (input: PluginsToggleInput) => Promise<PluginsToggleResult>;
	"plugins.readSkillDoc": (input: PluginsReadSkillDocInput) => Promise<PluginsReadSkillDocResult>;
	"plugins.openSidecar": (input: PluginsOpenSidecarInput) => Promise<PluginsSidecarStatusDto>;
	"plugins.stopSidecar": (input: PluginsStopSidecarInput) => Promise<{ readonly ok: true }>;
	"plugins.sidecarStatus": (input?: PluginsStopSidecarInput) => Promise<readonly PluginsSidecarStatusDto[]>;
	"plugins.sidecarAction": (input: PluginsSidecarActionInput) => Promise<PluginsSidecarActionResult>;
	"plugins.exportSidecarDataset": (
		input: PluginsExportSidecarDatasetInput,
	) => Promise<PluginsExportSidecarDatasetResult>;
}
