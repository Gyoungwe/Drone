import type { LocalLayaStatusView, TodoItem } from "@drone/shared";
import type { BackendServices } from "../create-backend";
import type { ProjectSpaceService } from "../project/project-space";
import type {
	AskRequest,
	ConnectionState,
	InsectId,
	MobileAccessMode,
	PermissionDecision,
	PermissionRequest,
} from "./client-types";

export * from "./client-types";
export type {
	ConnectorAccessMode,
	ConnectorAuthKind,
	ConnectorCatalogBrowseParams,
	ConnectorCatalogBrowseResult,
	ConnectorCatalogExposure,
	ConnectorCatalogItem,
	ConnectorCatalogSourceId,
	ConnectorCatalogSourceInfo,
	ConnectorCategory,
	ConnectorTransport,
	InstallCatalogConnectorInput,
	InstallCatalogConnectorResult,
} from "./types-connectors";
export type {
	KnowledgeProposal,
	KnowledgeProposalPreview,
	KnowledgeProposalResolution,
	KnowledgeRelationItem,
	KnowledgeRelations,
	LiteratureAnnotation,
	LiteratureAnnotationColor,
	LiteratureAnnotationKind,
	LiteratureAskOptions,
	LiteratureAskTurn,
	LiteratureCitation,
	LiteratureExcerptPayload,
	LiteratureOutlineItem,
	LiteraturePreviewResult,
	LiteratureRecord,
	LiteratureSearchHit,
	LiteratureSuggestedMetadata,
	LiteratureUpdatePatch,
	ResolveKnowledgeProposalOptions,
} from "./types-knowledge";
export type {
	DroneSourceLockFileEntry,
	DroneSourceLockV1,
	InstallSkillFinding,
	InstallSkillInput,
	InstallSkillResult,
	InstallSkillScriptFile,
	RemoteSkillCatalogItem,
	RemoveSkillInput,
	RemoveSkillResult,
	SkillCatalogBrowseParams,
	SkillCatalogBrowseResult,
	SkillCatalogSourceId,
	SkillCatalogSourceInfo,
} from "./types-skills";
export type {
	ConfirmationKind,
	ConfirmationTelemetryStats,
	KnowledgeTelemetryStats,
	MemoryTelemetryStats,
	RoutingEngine,
	RoutingManualVerdict,
	RoutingMatchVerdict,
	RoutingTelemetryStats,
	RoutingTurnRecord,
	SessionAcceptanceTelemetry,
	SessionTelemetrySummary,
	SessionUsageTelemetryStats,
	SkillTelemetryItem,
	SkillTelemetryStats,
	TelemetryExportResult,
	ToolSource,
	ToolTelemetryItem,
	ToolTelemetryStats,
} from "./types-telemetry";
export type {
	RecordUsageEventResult,
	UsageCategory,
	UsageCounterItem,
	UsageDailyPoint,
	UsageModelItem,
	UsageRecommendation,
	UsageStatsReport,
	UsageTokenTotals,
} from "./types-usage";
export interface StatusBarItem {
	readonly id: string;
	readonly align: "left" | "right";
	readonly label: string;
	readonly detail?: string;
	readonly tone?: "neutral" | "ok" | "working" | "warn" | "err";
}

export interface AccountQuotaProviderItem {
	readonly provider?: string;
	readonly accountName: string;
	readonly tier?: string;
	readonly fiveHourRemainingPct: number;
	readonly sevenDayRemainingPct: number;
}

export interface AccountQuotaSnapshot {
	accountName: string;
	fiveHourRemainingPct: number;
	sevenDayRemainingPct: number;
	provider?: string;
	tier?: string;
	providers?: readonly AccountQuotaProviderItem[];
}

export interface MemoryItem {
	id: string;
	scope: "project" | "global";
	title: string;
	content: string;
	projectCwd?: string;
	updatedAt: number;
}

export interface MemoryProposal {
	id: string;
	sourcePath: string;
	sourceSessionTitle?: string;
	title: string;
	summary: string;
	suggestedScope: "project" | "global";
	status: "pending" | "accepted" | "dismissed";
}

export interface ResolveProposalOptions {
	readonly projectCwd?: string;
	readonly editedTitle?: string;
	readonly editedContent?: string;
}

export interface BuiltinExtensionInfo {
	source: string;
	id: string;
	name: string;
	version: string;
	description: string;
	enabled: boolean;
}

export interface LocalExtensionEntry {
	source: string;
	id: string;
	path: string;
	label: string;
	enabled: boolean;
	loadedAt: number;
}

export interface ComputeHost {
	id: string;
	label: string;
	address: string;
	scheduler: "slurm" | "ssh";
	online: boolean;
	cpuUsage: number;
	memUsage: number;
}

export interface ComputeJob {
	sessionId?: string;
	started?: number;
	finished?: number;
	exitCode?: number;
	cwd?: string;
	id: string;
	hostId: string;
	name: string;
	state: "queued" | "running" | "succeeded" | "failed" | "cancelled";
	progress: number;
	elapsed: string;
	command?: string;
	logSnippet?: string;
}

export interface BotRunRecord {
	readonly id: string;
	readonly title: string;
	readonly taskTitle?: string;
	readonly status: "running" | "done" | "failed" | "queued" | "skipped";
	readonly startedAt?: string;
	readonly finishedAt?: string;
	readonly durationMs?: number;
	readonly durationText?: string;
	readonly summary?: string;
}

export interface BotHandoffRecord {
	readonly id: string;
	readonly peerBotId?: string;
	readonly peerName: string;
	readonly direction: "in" | "out";
	readonly title: string;
	readonly status: string;
	readonly summary?: string;
	readonly updatedAt?: string;
	readonly toBotId?: InsectId;
	readonly at?: string;
}

export interface BotSquadronMember {
	model: string | null;
	modelFallback: boolean;
	id: InsectId;
	nameZh: string;
	nameEn: string;
	role: string;
	status: "idle" | "running" | "blocked";
	progressText: string;
	handoffSummary?: string;
	soulContent?: string;
	memoryContent?: string;
	recentRuns?: readonly BotRunRecord[];
	handoffs?: readonly BotHandoffRecord[];
}

export interface ScheduleRunRecord {
	readonly id: string;
	readonly startedAt: string;
	readonly finishedAt?: string;
	readonly outcome: "passed" | "failed" | "running" | "skipped";
	readonly summary?: string;
}

export interface ScheduleEntry {
	id: string;
	botId: InsectId;
	title: string;
	task?: string;
	rhythm: string;
	enabled: boolean;
	nextRunAt: string;
	lastRunAt?: string;
	lastOutcome?: "passed" | "failed" | "running" | "idle" | "skipped";
	lastError?: string;
	recentRuns?: readonly ScheduleRunRecord[];
}

export interface ModelInfo {
	providerName: string;
	provider: string;
	id: string;
	label: string;
	contextWindow: number;
	enabled?: boolean;
	supportsVision?: boolean;
}

export interface ProviderAuthInfo {
	readonly provider: string;
	readonly label: string;
	readonly authKind: "oauth" | "api-key";
	readonly connected: boolean;
	readonly accountHint?: string;
}

export interface SkillCatalogEntry {
	readonly id: string;
	readonly repo: string;
	readonly name: string;
	readonly version: string;
	readonly summarySource: "original" | "generated" | "zh";
	readonly summaryZh: string;
	readonly summaryEn: string;
	readonly detailMarkdown: string;
	readonly updatable?: boolean;
	readonly source?: string;
	readonly removable?: boolean;
	readonly usageCount?: number;
	readonly lastUsedAt?: string | null;
}

export interface IntegrationToggleEntry {
	readonly id: string;
	readonly kind: "mcp" | "acp";
	readonly name: string;
	readonly detail: string;
	readonly enabled: boolean;
	readonly version?: string;
	readonly binaryPath?: string;
	readonly fullPermission?: boolean;
	readonly fullPermissions?: boolean;
	readonly toolRouting?: boolean;
	readonly available?: boolean;
	readonly transport?: "https" | "stdio";
	readonly url?: string;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly routeCapabilities?: readonly string[];
}

export interface FastBrainStatus {
	installed: boolean;
	mode: "local" | "jev" | null;
	keySet: boolean;
	model?: string;
	availableModels?: string[];
	latencyMs?: number;
	localLaya?: LocalLayaStatusView;
}

export interface DroneSettingsSnapshot {
	language: "zh" | "en";
	defaultModel: string;
	autoCompact: boolean;
	permissionMode: "default" | "full";
	fastBrainEnabled?: boolean;
	fastBrainModel?: string;
	fastBrainLatencyMs?: number;
	translationModel?: string;
	webdavUrl?: string;
	webdavEnabled?: boolean;
	webdavUsername?: string;
	webdavPasswordSet?: boolean;
}

export interface MobileLinkDevice {
	id: string;
	name: string;
	lastSeenAt?: string;
	online: boolean;
}

export interface MobileLinkStatus {
	enabled: boolean;
	connectedDevices: number;
	accessMode: MobileAccessMode;
	gatewayOrigin?: string;
	pairingCode?: string;
	pairingUrl?: string;
	devices?: MobileLinkDevice[];
}

export type DroneEvent =
	| { type: "context_evaporated"; sessionId: string; count: number }
	| {
			type: "stream_delta";
			sessionId: string;
			messageId: string;
			delta: string;
			done?: boolean;
			todos?: TodoItem[];
	  }
	| {
			type: "tool_stage";
			sessionId: string;
			stage: string;
			phase: "running" | "done" | "error";
			progress?: number;
	  }
	| { type: "ask_request"; request: AskRequest }
	| { type: "ask_resolved"; sessionId: string; requestId: string }
	| { type: "permission_request"; request: PermissionRequest }
	| { type: "permission_resolved"; requestId: string; decision: PermissionDecision }
	| { type: "job_updated"; job: ComputeJob }
	| { type: "connection_state"; state: ConnectionState; detail?: string }
	| { type: "access_mode"; mode: MobileAccessMode }
	| { type: "local_laya_progress"; status: LocalLayaStatusView };

export class NshHostError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "NshHostError";
	}
}
export type HostCallInvoker = (method: string, args: unknown[], timeoutMs?: number) => Promise<unknown>;
export type RpcHandler = (...args: unknown[]) => Promise<unknown> | unknown;

export interface NshHostContext {
	readonly onClose?: (callback: () => void) => void;
	readonly backend: Partial<BackendServices>;
	readonly extensionRoots?: readonly string[];
	readonly projectSpace?: ProjectSpaceService;
	readonly activateVault?: (path: string) => Promise<void>;
	readonly agentDir: string;
	readonly defaultCwd: string;
	readonly messageIds?: Map<string, string>;
	readonly workspaceRoots: Set<string>;
	readonly emitEvent: (event: DroneEvent) => void;
	readonly subscribeEvents?: (listener: (event: DroneEvent) => void) => () => void;
	readonly invokeRpc?: (method: string, args: unknown[]) => Promise<unknown>;
	readonly callHost?: HostCallInvoker;
	readonly telemetry?: import("./handlers/session-telemetry").SessionTelemetryCollector;
}
