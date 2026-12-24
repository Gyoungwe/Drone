export type McpServerRuntimeStatus =
	| "connected"
	| "cached"
	| "failed"
	| "needs-auth"
	| "not-connected"
	| "disabled"
	| "blocked";

export interface McpServerStatus {
	name: string;
	status: McpServerRuntimeStatus;
	toolCount: number;
	directToolCount?: number;
	resourceCount?: number;
	failedAgoSeconds?: number;
	disabled: boolean;
	listenState?: string;
	catalogStale?: boolean;
	/** Why the runtime refused a project-scoped server (e.g. project servers need approval). */
	blockedReason?: string;
}

/**
 * MCP runtime state as seen by the host:
 * - `missing`: no MCP runtime is mounted for this host.
 * - `starting`: Pi native MCP is enabled but has not reported status for this project yet.
 * - `running`: the MCP runtime reported at least one status snapshot.
 */
export type McpRuntimeState = "missing" | "starting" | "running";

export interface McpStatus {
	version: 1;
	servers: McpServerStatus[];
	totalTools: number;
	totalResources: number;
	connectedCount: number;
	disabledCount: number;
	runtime?: McpRuntimeState;
}

export interface McpConfigServer {
	name: string;
	transport: "stdio" | "http" | "socket" | "unknown";
	command?: string;
	url?: string;
	disabled: boolean;
	scope: "user" | "project";
	sourcePath: string;
}

export interface McpConfigSnapshot {
	path: string;
	cwd: string | null;
	servers: McpConfigServer[];
	/** Metadata-only diagnostics for external/project MCP entries. */
	diagnostics?: import("./mcp-external").McpDiagnostic[];
}

export interface McpStatusEvent {
	cwd: string;
	status: McpStatus;
}

/** MCP runtime implementation: Pi 1.7 built-in MCP extension (no external adapter package). */
export const MCP_RUNTIME_KIND = "pi-native" as const;

const SERVER_STATUSES: ReadonlySet<string> = new Set<McpServerRuntimeStatus>([
	"connected",
	"cached",
	"failed",
	"needs-auth",
	"not-connected",
	"disabled",
	"blocked",
]);

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/**
 * Reduce a runtime status snapshot (Pi native MCP `drone:mcp/status/v1` or legacy
 * `pi-mcp-adapter/status/v1`) to the host contract.
 * Unknown fields are dropped and unknown server states become `not-connected`, so a newer
 * runtime can never break the strict IPC schema. Returns null for payloads that are not snapshots.
 */
export function normalizeMcpStatus(payload: unknown, runtime: McpRuntimeState = "running"): McpStatus | null {
	if (!payload || typeof payload !== "object") return null;
	const raw = payload as Record<string, unknown>;
	if (raw.version !== 1 || !Array.isArray(raw.servers)) return null;
	const servers: McpServerStatus[] = [];
	for (const item of raw.servers) {
		if (!item || typeof item !== "object") continue;
		const server = item as Record<string, unknown>;
		if (typeof server.name !== "string" || !server.name) continue;
		const status =
			typeof server.status === "string" && SERVER_STATUSES.has(server.status)
				? server.status
				: "not-connected";
		servers.push({
			name: server.name,
			status: status as McpServerRuntimeStatus,
			toolCount: count(server.toolCount),
			...(server.directToolCount !== undefined ? { directToolCount: count(server.directToolCount) } : {}),
			...(server.resourceCount !== undefined ? { resourceCount: count(server.resourceCount) } : {}),
			...(typeof server.failedAgoSeconds === "number" && server.failedAgoSeconds >= 0
				? { failedAgoSeconds: server.failedAgoSeconds }
				: {}),
			disabled: server.disabled === true,
			...(typeof server.listenState === "string" ? { listenState: server.listenState } : {}),
			...(server.catalogStale === true ? { catalogStale: true } : {}),
			...(typeof server.blockedReason === "string" ? { blockedReason: server.blockedReason } : {}),
		});
	}
	return {
		version: 1,
		servers,
		totalTools: count(raw.totalTools),
		totalResources: count(raw.totalResources),
		connectedCount: count(raw.connectedCount),
		disabledCount: count(raw.disabledCount),
		runtime,
	};
}

export interface McpManifestServer {
	name: string;
	description?: string;
	transport: "stdio" | "http";
	command?: string;
	args?: string[];
	url?: string;
	protocol?: "2026-07-28" | "auto";
}

/** What the user confirms before `addFromManifest`; `sha256` binds the confirmation to these bytes. */
export interface McpManifestPreview {
	manifestUrl: string;
	finalUrl: string;
	sha256: string;
	bytes: number;
	server: McpManifestServer;
	/** A server with the same name is already configured; installing would be refused. */
	conflict: boolean;
}

/** Install receipt: manifest identity plus the read-back user-level MCP configuration. */
export interface McpManifestReceipt {
	manifestUrl: string;
	finalUrl: string;
	sha256: string;
	server: McpManifestServer;
	configPath: string;
	config: McpConfigSnapshot;
}

export {
	MCP_PRESETS,
	type McpPreset,
	type McpPresetExposure,
	type McpPresetId,
	type McpTccGuidance,
} from "./mcp-presets";
