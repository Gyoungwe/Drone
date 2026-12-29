import type { IntegrationToggleEntry, McpServerRefreshResult } from "./host-types.ts";

export type McpExposure = "deferred" | "codemode" | "hidden" | "direct";
export type McpConfigScope = "global" | "project";

export interface McpSecretFieldSummary {
	readonly key: string;
	readonly isSet: boolean;
}

export interface McpReloadFailure {
	readonly sessionId: string;
	readonly error: string;
}

export interface McpReloadReceipt {
	readonly reloaded: number;
	readonly deferred: number;
	readonly failed: readonly McpReloadFailure[];
	readonly matchedSessions?: number;
}

export interface McpServerConfig {
	readonly enabled?: boolean;
	readonly exposure?: McpExposure;
	readonly url?: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
	readonly cwd?: string;
	readonly timeout?: number;
	readonly description?: string;
}

export interface McpServerInput {
	readonly name?: string;
	readonly transport?: "https" | "streamable-http" | "stdio";
	readonly url?: string;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly env?: Readonly<Record<string, string | null>>;
	readonly headers?: Readonly<Record<string, string | null>>;
	readonly cwd?: string | null;
	readonly stdioCwd?: string | null;
	readonly timeout?: number | null;
	readonly description?: string | null;
	readonly exposure?: McpExposure;
	readonly enabled?: boolean;
	readonly scope?: McpConfigScope;
	readonly projectCwd?: string;
}

export interface McpServerView extends IntegrationToggleEntry {
	readonly scope?: McpConfigScope;
	readonly overriddenByProject?: boolean;
	readonly configPath?: string;
	readonly headers?: readonly McpSecretFieldSummary[];
	readonly envKeys?: readonly McpSecretFieldSummary[];
	readonly cwd?: string;
	readonly timeout?: number;
	readonly description?: string;
	readonly builtinMcpEnabled?: boolean;
}

export interface McpServerMutationResult extends McpServerView {
	readonly reload: McpReloadReceipt;
}

export interface RemoveMcpServerInput {
	readonly id?: string;
	readonly name?: string;
	readonly scope?: McpConfigScope;
	readonly cwd?: string;
	readonly projectCwd?: string;
}

export interface RemoveMcpServerResult {
	readonly ok: true;
	readonly id: string;
	readonly scope: McpConfigScope;
	readonly clearedOAuth: boolean;
	readonly reload: McpReloadReceipt;
}

export interface AuthorizeConnectorInput {
	readonly id?: string;
	readonly name?: string;
	readonly cwd?: string;
	readonly projectCwd?: string;
}

export interface AuthorizeConnectorResult {
	readonly ok: true;
	readonly reload: McpReloadReceipt;
}

export interface McpServerRefreshWithReloadResult extends McpServerRefreshResult {
	readonly reload?: McpReloadReceipt;
}
