import type {
	AskRequest,
	AskResolved,
	DroneRuntime,
	ImageInput,
	LoginEventPayload,
	PromptReceipt,
	SessionEvent,
	SessionMeta,
	TrustRequest,
} from "@drone/shared";
import type { ScheduleUpdatedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { McpService } from "../mcp/service";
import type { ProjectResourceLoader } from "../project/trust-loader";
import type { AskGate } from "../session/ask-gate";
import type { ModelWaitMonitor } from "../session/model-wait";
import type { PendingQueueCoordinator } from "../session/pending-queue";
import type { EventRateTracker } from "../session/rates";
import type { SessionRecovery } from "../session/recovery";
import type { RegisteredSession, SessionRegistry } from "../session/registry";
import type { StreamGuard } from "../session/stream-guard";
import type { SessionTraces } from "../session/traces";
import type { ModelRuntime, SessionEngine } from "../session-engine/engine";
import type { SessionExtensionDependencies } from "../session-engine/extensions";
import type { AgentSession, EventBus } from "../session-engine/sdk";
import type { SessionServiceOptions } from "../session-service";
import type { ModelSettingsService } from "../settings/models";
import type { SettingsService } from "../settings/settings";
import type { StorageRegistry } from "../storage/registry";
import type { ToolManifest } from "../tools/manifest";
import type { ZoteroService } from "../zotero/service";
import type { ApprovalDecision, ApprovalService } from "./approvals";
import type { PackageService } from "./packages";
import type { PermissionSettingsService } from "./permissions";
import type { ProjectTrustService } from "./project-trust";
import type { SessionConstructionService } from "./session-construction";
import type { SessionControlService } from "./session-control";
import type { SessionLifecycleService } from "./session-lifecycle";
import type { SessionMessageService } from "./session-messages";
import type { SessionModelsService } from "./session-models";
import type { SessionPermissionService } from "./session-permissions";
import type { SessionResourceService } from "./session-resources";
import type { SubagentService } from "./subagents";

export interface SessionEventPort {
	emit(sessionId: string, event: SessionEvent): void;
	onEvent(handler: (sessionId: string, event: SessionEvent) => void): () => void;
	clear(): void;
}

export interface LiveSubagentControl {
	steer(message: string, mode?: "steer" | "followUp"): Promise<void>;
	reply(requestId: string, message: string): boolean;
}

/** Typed composition port shared by the façade and its extracted services. */
export interface SessionHost {
	readonly options: SessionServiceOptions;
	runtime: DroneRuntime;
	readonly registry: SessionRegistry;
	readonly harness: import("../extensions/harness-host").HarnessHost;
	readonly fastbrain?: ReturnType<typeof import("../extensions/fastbrain").loadFastbrain>;
	readonly askHandlers: Set<(req: AskRequest) => void>;
	readonly askResolvedHandlers: Set<(result: AskResolved) => void>;
	readonly trustHandlers: Set<(req: TrustRequest) => void>;
	readonly loginHandlers: Set<(payload: LoginEventPayload) => void>;
	readonly liveSubagents: Map<string, LiveSubagentControl>;
	/** Bot host runtime (bundled verification, confirmations, signing, pi-bots/store). */
	readonly bots: import("../bots/host-runtime").BotHostRuntime;
	mcp: McpService;
	permissions: PermissionSettingsService;
	approvals: ApprovalService;
	readonly zotero: ZoteroService;
	readonly sessionTools: Map<string, ToolManifest>;
	readonly askGates: Map<string, Set<AskGate>>;
	readonly activeEventBuses: Set<EventBus>;
	readonly sessionPermissions: SessionPermissionService;
	projectTrust: ProjectTrustService;
	readonly traces: SessionTraces;
	storage: StorageRegistry;
	readonly streamGuard: StreamGuard;
	readonly recovery: SessionRecovery;
	readonly modelWait: ModelWaitMonitor;
	pendingQueue: PendingQueueCoordinator<AgentSession>;
	readonly eventRates: EventRateTracker;
	getEventService(): SessionEventPort;
	setEventService(service: SessionEventPort): void;
	messageService: SessionMessageService;
	control: SessionControlService;
	modelsService: SessionModelsService;
	resources: SessionResourceService;
	construction: SessionConstructionService;
	projectLoader: ProjectResourceLoader;
	readonly sessionEngine: SessionEngine;
	lifecycle: SessionLifecycleService;
	archive: import("./session-archive").SessionArchiveService;
	countPendingAsks(sessionId: string): number;
	readonly settings: SettingsService;
	readonly models: ModelSettingsService;
	readonly modelPrefs: ModelSettingsService;
	packages: PackageService;
	subagents: SubagentService;

	getModelRuntime(): Promise<ModelRuntime>;
	sessionExtensionDependencies(): SessionExtensionDependencies;
	reloadMcpSessions(cwd?: string): Promise<import("./session-resources").McpReloadReceipt | undefined>;
	emitEvent(sessionId: string, event: SessionEvent): void;
	abort(sessionId: string): Promise<import("./session-control-abort").AbortSessionResult | undefined>;
	prompt(sessionId: string, text: string, images?: ImageInput[]): Promise<PromptReceipt>;
	openSession(path: string): Promise<SessionMeta>;
	closeSession(sessionId: string): Promise<void>;
	listAllSessions(): Promise<SessionMeta[]>;
	findSessionMeta?(sessionId: string): Promise<SessionMeta | undefined>;
	requireSession(sessionId: string): RegisteredSession;
	toMetaOrThrow(sessionId: string): SessionMeta;
	registerAskGate(sessionId: string, gate: AskGate): void;
	dispatchAskRequest(request: AskRequest): boolean;
	dispatchAskResolved(result: AskResolved): void;
	dispatchScheduleUpdated?(event: ScheduleUpdatedEvent): void;
	dispatchTrustRequest(request: TrustRequest): void;
	persistPermissionDecision(decision: ApprovalDecision): void;
}
