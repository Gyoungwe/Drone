import type {
	AskRequest,
	AskResolved,
	AskResponse,
	ContextManagerMode,
	LoginEventPayload,
	PermissionMode,
	ProjectTrustState,
	SessionEvent,
	SessionMessage,
	SessionMeta,
	SessionsApi,
	TrustAnswer,
	TrustRequest,
} from "@drone/shared";
import type { ScheduleUpdatedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { AbortSessionResult } from "./services/session-control-abort";
import type { McpReloadReceipt } from "./services/session-resources";
import type { StorageRegistry } from "./storage/registry";

/**
 * Host-facing session boundary. This is deliberately structural: desktop and
 * future hosts depend on the transport/session contract and lifecycle
 * events, while the concrete SessionService remains an internal composition-root
 * implementation.  Compatibility-only domain delegates are intentionally not
 * part of this port.
 */
export interface SessionServicePort extends Omit<SessionsApi, "replySubagentSupervisor" | "abort"> {
	abort(sessionId: string): Promise<AbortSessionResult | undefined>;
	/**
	 * Host-facing session boundary. Domain services intentionally do not live
	 * here; consumers should obtain them from BackendServices. SessionService
	 * composes the concrete implementation; callers use this typed port
	 * as the host contract.
	 */
	replySubagentSupervisor(sessionId: string, requestId: string, message: string): void | Promise<void>;
	init(): Promise<void>;
	getStorageRegistry(): StorageRegistry;
	getEventRates(): Map<string, { window60s: number[]; lastEventAt: number }>;
	onEvent(handler: (sessionId: string, event: SessionEvent) => void): () => void;
	onAskRequest(handler: (request: AskRequest) => void): () => void;
	onAskResolved?(handler: (result: AskResolved) => void): () => void;
	onScheduleUpdated?(handler: (event: ScheduleUpdatedEvent) => void): () => void;
	onTrustRequest(handler: (request: TrustRequest) => void): () => void;
	onLoginEvent(handler: (payload: LoginEventPayload) => void): () => void;
	respondAsk(requestId: string, response: AskResponse, ownerId?: number): boolean;
	listPendingAsks(ownerId?: number): AskRequest[];
	respondTrust(requestId: string, answer: TrustAnswer): void;
	listPendingTrusts(): TrustRequest[];
	getProjectTrust(cwd: string): ProjectTrustState;
	reviewProjectTrust(cwd: string): Promise<ProjectTrustState>;
	listProjectAllowed(cwd: string): string[];
	revokeProjectAllowed(cwd: string, pattern: string): string[];
	getSessionPermissionMode(sessionId: string): PermissionMode;
	setSessionPermissionMode(sessionId: string, mode: PermissionMode): void;
	getContextManagerConfig(): { mode: ContextManagerMode };
	setContextManagerMode(mode: ContextManagerMode): void;
	getChannelWatchConfig(): { enabled: boolean };
	setChannelWatchEnabled(enabled: boolean): void;
	peekSessionMessages(sessionId: string, knownMeta?: SessionMeta): Promise<SessionMessage[] | null>;
	findSessionMeta?(sessionId: string): Promise<SessionMeta | undefined>;
	invalidateListCache?(): void;
	invalidateSlashCommandCache?(cwd?: string): void;
	listActiveSessionRuntime(): Array<{
		sessionId: string;
		streaming: boolean;
		compacting: boolean;
		runStartedAt?: number;
		activeRunId?: string;
	}>;
	checkSessionWritable(sessionId: string): "ok" | "not_found" | "read_only";
	/** Reload idle sessions' resource loaders after user-level skills or MCP config changes. */
	reloadMcpSessions?(cwd?: string): Promise<McpReloadReceipt | undefined>;
	appendCustomEntry?(sessionId: string, customType: string, data?: unknown): void;
	broadcastPiBotsEvent?(topic: string, payload: Record<string, unknown>): void;
}
