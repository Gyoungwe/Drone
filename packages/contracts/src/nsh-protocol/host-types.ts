import type {
	AskRequest,
	ConnectionState,
	DeliveredArtifact,
	MobileAccessMode,
	PermissionDecision,
	PermissionRequest,
	SubagentHandoffSnapshot,
} from "./client-types.ts";
import type { NshRemoteRpcMethods, RemoteBindingUpdatedEvent } from "./remote-types.ts";
import type { ResearchPlanUpdatedEvent } from "./research-plan-types.ts";
import type {
	BotAvatarStyle,
	LocalLayaStatusView,
	LocalLayaUpdateCheckResult,
	SessionActivityKind,
	TodoItem,
} from "./shared-types.ts";
import type { ResourceProposalReceiptEvent } from "./types-approval.ts";
import type { AuthLoginEvent, NshAuthRpcMethods } from "./types-auth.ts";
import type { NshBotsRpcMethods } from "./types-bots.ts";
import type { ScheduleEvent } from "./types-calendar.ts";
import type { ComputerUseProgressEvent, NshComputerUseRpcMethods } from "./types-computer-use.ts";
import type {
	BioContextBrowseParams,
	BioContextBrowseResult,
	BioContextServerToolsParams,
	BioContextServerToolsResult,
} from "./types-connectors.ts";
import type { ChatInlineImage } from "./types-inline-media.ts";
import type { KnowledgeActivityEvent, NshKnowledgeRpcMethods } from "./types-knowledge.ts";
import type { LocalEmbedProgressEvent, NshLocalEmbedRpcMethods } from "./types-local-embed.ts";
import type { NshMcpAppsRpcMethods } from "./types-mcp-apps.ts";
import type {
	MemoryGroomSuggestedEvent,
	MemoryLedgerChangedEvent,
	NshMemoryLifecycleRpcMethods,
} from "./types-memory.ts";
import type { AccountsChangedEvent, NshPluginAccountsRpcMethods } from "./types-plugin-accounts.ts";
import type {
	NshPluginsRpcMethods,
	PluginsChangedEvent,
	SidecarStatusChangedEvent,
} from "./types-plugins.ts";
import type { NshResearchLedgerRpcMethods, ResearchLedgerUpdatedEvent } from "./types-research-ledger.ts";
import type {
	NshSkillsRpcMethods,
	SkillRepoUpdateCheckResult,
	SkillRepoUpdateInput,
	SkillRepoUpdateResult,
	SkillTranslateInput,
	SkillTranslateResult,
} from "./types-skills.ts";
import type {
	NshSlidesRpcMethods,
	SlideDeckUpdatedEvent,
	SlideRuntimeProgressEvent,
} from "./types-slides.ts";
import type { NshUiOverridesRpcMethods } from "./types-ui-overrides.ts";
import type { NshUiViewsRpcMethods, UiCustomizationUpdatedEvent } from "./types-ui-spec.ts";
import type { NshUpdatesRpcMethods, UpdateProgressEvent, UpdateStateChangedEvent } from "./types-updates.ts";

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

export type * from "./remote-types.ts";
export type * from "./types-auth.ts";
export type * from "./types-bots.ts";
export type * from "./types-computer-use.ts";
export type * from "./types-inline-media.ts";
export type * from "./types-memory.ts";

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

export interface ComputeJob {
	sessionId?: string;
	readonly projectDir?: string;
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

export interface ModelInfo {
	providerName: string;
	provider: string;
	id: string;
	label: string;
	contextWindow: number;
	enabled?: boolean;
	supportsVision?: boolean;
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
	readonly usageCount?: number;
	readonly lastUsedAt?: string | null;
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
	readonly exposure?: "codemode" | "deferred" | "hidden" | "direct";
	readonly url?: string;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly routeCapabilities?: readonly string[];
}

export interface McpToolInfo {
	readonly name: string;
	readonly exposure: string;
	readonly description?: string;
}

export interface McpServerRefreshResult {
	readonly ok: boolean;
	readonly name: string;
	readonly toolCount: number;
	readonly tools: readonly McpToolInfo[];
	readonly error?: string;
	readonly latencyMs: number;
}

export type OpsDeleteJobInput = { readonly id: string };
export type OpsDeleteJobResult = { readonly deleted: boolean; readonly id: string };
export type OpsClearFinishedJobsResult = {
	readonly deletedCount: number;
	readonly deletedIds: readonly string[];
};

export type FastBrainDecisionPointKey =
	| "catalogClassify"
	| "turnRouting"
	| "routineScreening"
	| "recallGate"
	| "recallRerank"
	| "memoryWriteGate";

export interface FastBrainDecisionPoint {
	readonly key: FastBrainDecisionPointKey;
	readonly label: string;
	readonly labelZh: string;
	readonly labelEn: string;
	readonly enabled: boolean;
}

export interface FastBrainCorpusStats {
	readonly total: number;
	readonly withTeacher: number;
	readonly withOutcome: number;
	readonly byQuestion: Readonly<Record<string, number>>;
}

export type FastBrainCorpusExportMode = "clean-open" | "all";
export interface FastBrainCorpusExportResult {
	readonly canceled: boolean;
	readonly path?: string;
	readonly count: number;
	readonly mode: FastBrainCorpusExportMode;
}
export interface FastBrainCorpusClearResult {
	readonly cleared: number;
	readonly corpusStats: FastBrainCorpusStats;
}
export interface FastBrainPatchInput {
	readonly mode?: "local" | "jev" | null;
	readonly model?: string;
	readonly points?: Partial<Record<FastBrainDecisionPointKey, boolean>>;
	readonly corpusCaptureEnabled?: boolean;
}
export interface FastBrainStatus {
	installed: boolean;
	mode: "local" | "jev" | null;
	keySet: boolean;
	model?: string;
	availableModels?: string[];
	latencyMs?: number;
	localLaya?: LocalLayaStatusView;
	points?: readonly FastBrainDecisionPoint[];
	corpusCaptureEnabled?: boolean;
	corpusDir?: string;
	corpusStats?: FastBrainCorpusStats;
}

export interface DroneSettingsSnapshot {
	language: "zh" | "en";
	defaultModel: string;
	autoCompact: boolean;
	/** User-configured compaction trigger cap in tokens; null/undefined = auto (follow model contextWindow). */
	compactionMaxTriggerTokens?: number | null;
	permissionMode: "default" | "full";
	botAvatarStyle?: BotAvatarStyle;
	botAvatarLiveEyes?: boolean;
	fastBrainEnabled?: boolean;
	fastBrainModel?: string;
	fastBrainLatencyMs?: number;
	translationModel?: string;
	webdavUrl?: string;
	webdavEnabled?: boolean;
	webdavUsername?: string;
	webdavPasswordSet?: boolean;
	computerUseEnabled?: boolean;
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
			runStartedAt?: number;
			activeRunId?: string;
			sessionId: string;
			messageId: string;
			delta: string;
			done?: boolean;
			todos?: TodoItem[];
			readonly deliverables?: readonly DeliveredArtifact[];
			readonly images?: readonly ChatInlineImage[];
	  }
	| {
			type: "tool_stage";
			runStartedAt?: number;
			activeRunId?: string;
			sessionId: string;
			stage: string;
			phase: "running" | "done" | "error";
			progress?: number;
			readonly activityKind?: SessionActivityKind;
			readonly activityLabel?: string;
	  }
	| { type: "ask_request"; request: AskRequest }
	| { type: "ask_resolved"; sessionId: string; requestId: string }
	| { type: "permission_request"; request: PermissionRequest }
	| { type: "permission_resolved"; requestId: string; decision: PermissionDecision }
	| ResourceProposalReceiptEvent
	| { type: "job_updated"; job: ComputeJob }
	| { type: "connection_state"; state: ConnectionState; detail?: string }
	| { type: "access_mode"; mode: MobileAccessMode }
	| { type: "local_laya_progress"; status: LocalLayaStatusView }
	| LocalEmbedProgressEvent
	| ComputerUseProgressEvent
	| {
			type: "subagent_handoff";
			runStartedAt?: number;
			activeRunId?: string;
			sessionId: string;
			handoff: SubagentHandoffSnapshot;
	  }
	| {
			readonly type: "auth_changed";
			readonly provider?: string;
			readonly action: "login" | "logout" | "sync";
	  }
	| AuthLoginEvent
	| ResearchPlanUpdatedEvent
	| ResearchLedgerUpdatedEvent
	| ScheduleEvent
	| UpdateProgressEvent
	| UpdateStateChangedEvent
	| SlideDeckUpdatedEvent
	| SlideRuntimeProgressEvent
	| MemoryLedgerChangedEvent
	| MemoryGroomSuggestedEvent
	| KnowledgeActivityEvent
	| RemoteBindingUpdatedEvent
	| PluginsChangedEvent
	| AccountsChangedEvent
	| SidecarStatusChangedEvent
	| UiCustomizationUpdatedEvent;

export interface NshRpcV0403Methods
	extends NshAuthRpcMethods,
		NshBotsRpcMethods,
		NshComputerUseRpcMethods,
		NshKnowledgeRpcMethods,
		NshLocalEmbedRpcMethods,
		NshMcpAppsRpcMethods,
		NshMemoryLifecycleRpcMethods,
		NshPluginAccountsRpcMethods,
		NshPluginsRpcMethods,
		NshRemoteRpcMethods,
		NshResearchLedgerRpcMethods,
		NshSkillsRpcMethods,
		NshSlidesRpcMethods,
		NshUiOverridesRpcMethods,
		NshUiViewsRpcMethods,
		NshUpdatesRpcMethods {
	"ops.deleteJob": (input: OpsDeleteJobInput | string) => Promise<OpsDeleteJobResult>;
	"ops.clearFinishedJobs": () => Promise<OpsClearFinishedJobsResult>;
	"settings.checkSkillRepoUpdates": () => Promise<SkillRepoUpdateCheckResult>;
	"settings.updateSkillRepo": (input: SkillRepoUpdateInput | string) => Promise<SkillRepoUpdateResult>;
	"settings.translateSkills": (input?: SkillTranslateInput) => Promise<SkillTranslateResult>;
	"settings.listMcpServers": () => Promise<IntegrationToggleEntry[]>;
	"settings.refreshMcpServer": (input: { name: string } | string) => Promise<McpServerRefreshResult>;
	"settings.checkLocalLayaUpdate": () => Promise<LocalLayaUpdateCheckResult>;
	"settings.updateLocalLaya": () => Promise<LocalLayaStatusView>;
	"settings.browseBioContextCatalog": (params?: BioContextBrowseParams) => Promise<BioContextBrowseResult>;
	"settings.getBioContextServerTools": (
		params: BioContextServerToolsParams | string,
	) => Promise<BioContextServerToolsResult>;
}

export type HostCallInvoker = (method: string, args: unknown[], timeoutMs?: number) => Promise<unknown>;
export type RpcHandler = (...args: unknown[]) => Promise<unknown> | unknown;
