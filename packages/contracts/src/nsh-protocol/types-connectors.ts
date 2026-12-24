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
	readonly transport: ConnectorTransport;
	readonly url?: string;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly env?: Record<string, string>;
	readonly exposure?: ConnectorCatalogExposure;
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
