export type McpAppSessionState = "running" | "closed";
export type McpAppThemeMode = "warm" | "glass";

export interface McpAppDeclaredCspDto {
	readonly connectDomains?: readonly string[];
	readonly resourceDomains?: readonly string[];
	readonly frameDomains?: readonly string[];
	readonly baseUriDomains?: readonly string[];
}

export interface McpAppRejectedDomainDto {
	readonly domain: string;
	readonly reason: string;
}

export interface McpAppJsonRpcRequest {
	readonly jsonrpc: "2.0";
	readonly id?: string | number | null;
	readonly method: string;
	readonly params?: Readonly<Record<string, unknown>>;
}

export interface McpAppJsonRpcError {
	readonly code: number;
	readonly message: string;
	readonly data?: unknown;
}

export interface McpAppJsonRpcResponse {
	readonly jsonrpc: "2.0";
	readonly id: string | number | null;
	readonly result?: unknown;
	readonly error?: McpAppJsonRpcError;
}

export interface McpAppsOpenParams {
	readonly serverName: string;
	readonly resourceUri: string;
	readonly cwd?: string;
	readonly sessionId?: string;
	readonly themeMode?: McpAppThemeMode;
	readonly offlineMode?: boolean;
	readonly declaredCsp?: McpAppDeclaredCspDto;
}

export interface McpAppSessionDto {
	readonly instanceId: string;
	readonly panelKey: string;
	readonly serverName: string;
	readonly resourceUri: string;
	readonly state: McpAppSessionState;
	readonly url: string;
	readonly origin: string;
	readonly bootstrapTicket?: string;
	readonly csrfToken?: string;
	readonly bridgeToken?: string;
	readonly approvedDomains: readonly string[];
	readonly pendingApprovalDomains: readonly string[];
	readonly rejectedDomains: readonly McpAppRejectedDomainDto[];
	readonly offlineMode: boolean;
}

export interface McpAppsApproveDomainsParams {
	readonly instanceId: string;
	readonly domains: readonly string[];
}

export interface McpAppsApproveDomainsResult {
	readonly instanceId: string;
	readonly approvedDomains: readonly string[];
	readonly pendingApprovalDomains: readonly string[];
	readonly rejectedDomains: readonly McpAppRejectedDomainDto[];
	readonly cspHeader: string;
}

export interface McpAppsCallBridgeParams {
	readonly instanceId: string;
	readonly origin: string;
	readonly bridgeToken: string;
	readonly message: McpAppJsonRpcRequest;
}

export interface McpAppsCloseParams {
	readonly instanceId: string;
}

export interface McpAppsCloseResult {
	readonly ok: true;
	readonly instanceId: string;
	readonly closed: boolean;
}

export interface NshMcpAppsRpcMethods {
	"mcpApps.open": (params: McpAppsOpenParams) => Promise<McpAppSessionDto>;
	"mcpApps.approveDomains": (params: McpAppsApproveDomainsParams) => Promise<McpAppsApproveDomainsResult>;
	"mcpApps.callBridge": (params: McpAppsCallBridgeParams) => Promise<McpAppJsonRpcResponse>;
	"mcpApps.close": (params: McpAppsCloseParams) => Promise<McpAppsCloseResult>;
}
