import type { IntegrationToggleEntry } from "./host-types.ts";
import type { McpConfigScope, McpReloadReceipt } from "./types-mcp.ts";

export type ConnectorCatalogSourceId =
	| "curated-research"
	| "biocontext-registry"
	| "github-mcp-registry"
	| "official-mcp-registry";

export type ConnectorCatalogExposure = "deferred" | "codemode";
export type ConnectorTransport = "streamable-http" | "stdio";
export type ConnectorAuthKind = "none" | "oauth" | "api-key" | "local-runtime";
export type ConnectorAccessMode = "read-only" | "read-write";
export type ConnectorCategory = "biomedical" | "literature" | "lab-eln" | "workspace" | "tool-universe";

export interface ConnectorCatalogSourceInfo {
	readonly id: ConnectorCatalogSourceId;
	readonly label: string;
	readonly description: string;
	readonly homepage: string;
}

export interface ConnectorTccGuidance {
	readonly macosPermissions: readonly string[];
	readonly guideCommand: string;
	readonly statusCommand: string;
}

export interface ConnectorCatalogItem {
	readonly id: string;
	readonly serverName: string;
	readonly name: string;
	readonly description: string;
	readonly sourceId: ConnectorCatalogSourceId;
	readonly category: ConnectorCategory;
	readonly transport: ConnectorTransport;
	readonly url?: string | null;
	readonly urlEditable?: boolean;
	readonly urlPlaceholder?: string;
	readonly command?: string | null;
	readonly args?: readonly string[];
	readonly envHints?: readonly string[];
	readonly defaultExposure: ConnectorCatalogExposure;
	readonly authKind: ConnectorAuthKind;
	readonly accessMode: ConnectorAccessMode;
	readonly readOnly: boolean;
	readonly requiresWriteApproval?: boolean;
	readonly tccGuidance?: ConnectorTccGuidance;
	readonly license: string;
	readonly homepage: string;
	readonly stars?: number;
	readonly runtimeNote?: string | null;
	readonly installed: boolean;
	readonly installedServerName?: string | null;
}

export interface ConnectorCatalogBrowseParams {
	readonly source?: string;
	readonly query?: string;
	readonly refresh?: boolean;
	readonly cwd?: string;
	readonly projectCwd?: string;
}

export interface ConnectorCatalogBrowseResult {
	readonly sources: readonly ConnectorCatalogSourceInfo[];
	readonly activeSource: ConnectorCatalogSourceId;
	readonly items: readonly ConnectorCatalogItem[];
	readonly totalCount: number;
	readonly cached: boolean;
	readonly warning?: string | null;
}

export interface InstallCatalogConnectorInput {
	readonly id: string;
	readonly name: string;
	readonly sourceId?: ConnectorCatalogSourceId;
	readonly transport: ConnectorTransport;
	readonly url?: string;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly env?: Record<string, string>;
	readonly exposure?: ConnectorCatalogExposure;
	readonly toolCount?: number;
	readonly scope?: McpConfigScope;
	readonly cwd?: string;
	readonly projectCwd?: string;
}

export interface InstallCatalogConnectorResult {
	readonly ok: true;
	readonly serverName: string;
	readonly exposure: ConnectorCatalogExposure;
	readonly entry: IntegrationToggleEntry;
	readonly reload?: McpReloadReceipt;
}

export type BioContextDirectionId =
	| "genomics"
	| "single-cell"
	| "literature-clinical"
	| "protein-drug"
	| "pathway-kg"
	| "imaging-workflow";

export type BioContextInstallability = "installable" | "metadata-only" | "manual-review";
export type BioContextInstallMode = "cloud-https" | "local-stdio" | "metadata-only" | "manual-review";

export interface BioContextDirectionMeta {
	readonly id: BioContextDirectionId;
	readonly labelZh: string;
	readonly labelEn: string;
	readonly count: number;
}

export interface BioContextRuntimeAvailability {
	readonly uvx: boolean;
	readonly uv: boolean;
	readonly npx: boolean;
}

export interface BioContextToolSummary {
	readonly name: string;
	readonly description: string;
}

export interface BioContextCatalogItem {
	readonly id: string;
	readonly serverName: string;
	readonly name: string;
	readonly description: string;
	readonly direction: BioContextDirectionId;
	readonly installability: BioContextInstallability;
	readonly installMode: BioContextInstallMode;
	readonly manualReviewReason?: string | null;
	readonly transport?: ConnectorTransport | null;
	readonly url?: string | null;
	readonly command?: string | null;
	readonly args?: readonly string[];
	readonly envHints?: readonly string[];
	readonly requiredSecretEnvKeys?: readonly string[];
	readonly benignEnvDefaults?: Readonly<Record<string, string>>;
	readonly defaultExposure: ConnectorCatalogExposure;
	readonly authKind: ConnectorAuthKind;
	readonly license: string;
	readonly homepage: string;
	readonly codeRepository?: string | null;
	readonly keywords?: readonly string[];
	readonly toolCount: number;
	readonly unwrappedFromMcpRemote?: boolean;
	readonly installed: boolean;
	readonly installedServerName?: string | null;
}

export interface BioContextBrowseParams {
	readonly direction?: BioContextDirectionId | "all";
	readonly query?: string;
	readonly cloudOnly?: boolean;
	readonly includeMetadataOnly?: boolean;
	readonly refresh?: boolean;
	readonly cwd?: string;
	readonly projectCwd?: string;
}

export interface BioContextBrowseResult {
	readonly items: readonly BioContextCatalogItem[];
	readonly directions: readonly BioContextDirectionMeta[];
	readonly totalCount: number;
	readonly installableCount: number;
	readonly cloudCount: number;
	readonly cached: boolean;
	readonly offlineFallback: boolean;
	readonly fetchedAt: string | null;
	readonly warning?: string | null;
	readonly runtimeAvailability: BioContextRuntimeAvailability;
}

export interface BioContextServerToolsParams {
	readonly id: string;
}

export interface BioContextServerToolsResult {
	readonly id: string;
	readonly toolCount: number;
	readonly tools: readonly BioContextToolSummary[];
	readonly truncated: boolean;
}
