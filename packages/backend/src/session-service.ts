import { join } from "node:path";
import type {
	AskRequest,
	AskResolved,
	AskResponse,
	ContextManagerMode,
	CreateSessionOptions,
	DroneRuntime,
	ImageInput,
	LoginEventPayload,
	PermissionMode,
	PromptIds,
	PromptReceipt,
	QueueActionInput,
	SessionEvent,
	SessionMeta,
	SessionsSchemaTypes,
	TrustAnswer,
	TrustRequest,
} from "@drone/shared";
import type { Model } from "@earendil-works/pi-ai";
import { BotHostRuntime } from "./bots/host-runtime";
import { buildDiagnostics, type DiagnosticsOptions } from "./diagnostics";
import { isProviderEntry } from "./extensions/bundled";
import { loadFastbrain } from "./extensions/fastbrain";
import { HarnessHost, packagedExtensionRoots } from "./extensions/harness-host";
import type { HarnessSettingsLatest } from "./extensions/harness-model-settings";
import { withSharedLayaDesktopIntegration } from "./extensions/laya-worker-pool";
import { broadcastPiBotsEventOnBuses } from "./extensions/pi-bots-host";
import { createLogger } from "./log";
import type { McpService } from "./mcp/service";
import { walkProjectFiles } from "./project/files";
import type { ProjectResourceLoader } from "./project/trust-loader";
import type { ApprovalDecision, ApprovalService } from "./services/approvals";
import type { PackageService } from "./services/packages";
import type { PermissionSettingsService } from "./services/permissions";
import type { ProjectTrustService } from "./services/project-trust";
import {
	listProjectAllowed,
	readProjectTrustState,
	reviewProjectTrustState,
	revokeProjectAllowed,
} from "./services/project-trust-remedy";
import { createScheduleNotifier } from "./services/session-calendar";
import {
	buildSessionExtensionDeps,
	closeSessionOnHost,
	deleteSessionOnHost,
	disposeSessionHost,
	getChannelWatchConfigOnHost,
	getContextManagerConfigOnHost,
	initializeSessionComposition,
	makeSessionMoveDeps,
	persistPermissionDecisionOnHost,
	replySubagentSupervisorOnHost,
	setChannelWatchEnabledOnHost,
	setContextManagerModeOnHost,
	steerSubagentOnHost,
} from "./services/session-composition";
import type { SessionConstructionService } from "./services/session-construction";
import type { SessionControlService } from "./services/session-control";
import type { LiveSubagentControl, SessionEventPort } from "./services/session-host";
import type { SessionLifecycleService } from "./services/session-lifecycle";
import { SessionMessageService } from "./services/session-messages";
import type { SessionModelsService } from "./services/session-models";
import { moveSessionToProject } from "./services/session-move";
import { SessionPermissionService } from "./services/session-permissions";
import type { SessionResourceService } from "./services/session-resources";
import { listSubagentSessionsOnHost, openSubagentSessionOnHost } from "./services/subagent-sessions";
import type { SubagentService } from "./services/subagents";
import type { AskGate } from "./session/ask-gate";
import { ModelWaitMonitor } from "./session/model-wait";
import type { PendingQueueCoordinator } from "./session/pending-queue";
import { EventRateTracker } from "./session/rates";
import { SessionRecovery } from "./session/recovery";
import { SessionRegistry } from "./session/registry";
import { StreamGuard } from "./session/stream-guard";
import { SessionTraces } from "./session/traces";
import { getAgentDir, type ModelRuntime, SessionEngine } from "./session-engine/engine";
import type { AgentSession, EventBus } from "./session-engine/sdk";
import type { SessionServiceOptions } from "./session-service-options";
import { LoginService } from "./settings/login";
import { ModelSettingsService } from "./settings/models";
import { SettingsService } from "./settings/settings";
import { droneDir } from "./storage/drone-dir";
import type { StorageRegistry } from "./storage/registry";
import type { ToolManifest } from "./tools/manifest";
import { ZoteroService } from "./zotero/service";

const log = createLogger("backend");

export type { SessionServiceOptions } from "./session-service-options";

/** 组合会话服务的扁平单类实现（不依赖 Electron，主进程与独立 server 共用）。 */
export class SessionService {
	static readonly RECALLED_MARKER_TYPE = SessionMessageService.RECALLED_MARKER_TYPE;

	readonly runtime!: DroneRuntime;
	readonly registry = new SessionRegistry();
	readonly askHandlers = new Set<(req: AskRequest) => void>();
	readonly askResolvedHandlers = new Set<(result: AskResolved) => void>();
	readonly scheduleUpdates = createScheduleNotifier();
	readonly trustHandlers = new Set<(req: TrustRequest) => void>();
	readonly loginHandlers = new Set<(payload: LoginEventPayload) => void>();
	readonly activeEventBuses = new Set<EventBus>();
	readonly harnessSettingsLatest: HarnessSettingsLatest = { value: {} };
	onPiBotsWaitChanged?: (payload: Record<string, unknown>) => void;
	onPiBotsWaitTriggered?: (payload: Record<string, unknown>) => void;
	onPiBotsItemAnswered?: (payload: Record<string, unknown>) => void;
	onSshActivity?: (event: unknown, hostCwd?: string) => void;
	readonly liveSubagents = new Map<string, LiveSubagentControl>();
	readonly fastbrain: ReturnType<typeof loadFastbrain>;
	readonly harness: HarnessHost;
	readonly bots: BotHostRuntime;
	readonly mcp!: McpService;
	readonly permissions!: PermissionSettingsService;
	readonly approvals!: ApprovalService;
	readonly zotero = new ZoteroService();
	readonly sessionPermissions = new SessionPermissionService();
	private readonly parentMode = (id: string) => this.sessionPermissions.getMode(id);
	private readonly parentModel = (id: string) => this.registry.get(id)?.session.model;
	readonly projectTrust!: ProjectTrustService;
	readonly storage!: StorageRegistry;
	readonly subagents!: SubagentService;
	readonly sessionTools = new Map<string, ToolManifest>();
	readonly askGates = new Map<string, Set<AskGate>>();
	private readonly pendingAsks = new Map<string, Set<string>>();
	archive!: import("./services/session-archive").SessionArchiveService;
	readonly traces = new SessionTraces();
	readonly streamGuard = new StreamGuard();
	readonly recovery = new SessionRecovery();
	readonly modelWait = new ModelWaitMonitor(
		(sessionId, event) => this.emitEvent(sessionId, event),
		(sessionId) => this.abort(sessionId).then(() => undefined),
		{ resolveBaseUrl: (id) => this.parentModel(id)?.baseUrl },
	);
	readonly eventRates = new EventRateTracker();
	pendingQueue!: PendingQueueCoordinator<AgentSession>;
	private eventService!: SessionEventPort;
	messageService!: SessionMessageService;
	control!: SessionControlService;
	modelsService!: SessionModelsService;
	resources!: SessionResourceService;
	construction!: SessionConstructionService;
	projectLoader!: ProjectResourceLoader;
	readonly sessionEngine = new SessionEngine(() =>
		this.harness.bundled().flatMap((pkg) => pkg.entries.filter(isProviderEntry)),
	);
	readonly lifecycle!: SessionLifecycleService;
	/** @deprecated pass a runtime through the session-engine composition root. */
	modelRuntime?: ModelRuntime;
	readonly settings = new SettingsService(() => this.getModelRuntime());
	readonly models = new ModelSettingsService(
		join(droneDir(getAgentDir()), "model-prefs.json"),
		getAgentDir(),
	);
	readonly login = new LoginService({
		getRuntime: () => this.getModelRuntime(),
		send: (payload) => this.dispatchLoginEvent(payload),
		onLoginSettled: () => this.settings.invalidateCatalogCache(),
	});
	readonly packages!: PackageService;

	constructor(readonly options: SessionServiceOptions = {}) {
		const extensionRoots = this.options.desktopIntegration?.extensionPackageRoots ?? packagedExtensionRoots();
		this.fastbrain = loadFastbrain(getAgentDir, extensionRoots);
		this.harness = new HarnessHost({
			roots: () => this.options.desktopIntegration?.extensionPackageRoots ?? packagedExtensionRoots(),
			agentDir: () => getAgentDir(),
			keyProtector: () => this.options.hostKeyProtector,
		});
		this.harness.feedback = this.fastbrain?.decisionModel;
		this.bots = new BotHostRuntime({
			bundled: () => this.options.bundledBots,
			keyProtector: () => this.options.hostKeyProtector,
			keyDir: () => this.options.userDataDir,
			piBots: this.harness.piBots,
		});
		initializeSessionComposition(
			this,
			withSharedLayaDesktopIntegration(options, () => this.fastbrain),
		);
	}

	get modelPrefs(): ModelSettingsService {
		return this.models;
	}

	async init(): Promise<void> {
		await this.harness.credentials
			.migrateLegacy(join(getAgentDir(), "plugin-credentials.json"))
			.catch((error) => log.warn("legacy credential migration failed", { error: String(error) }));
		await this.getModelRuntime();
	}

	sessionExtensionDependencies = () => buildSessionExtensionDeps(this, this.parentMode, this.parentModel);
	broadcastPiBotsEvent = (topic: string, payload: Record<string, unknown>) =>
		broadcastPiBotsEventOnBuses(this.activeEventBuses, topic, payload);
	getModelRuntime = async (): Promise<ModelRuntime> =>
		this.modelRuntime ?? this.sessionEngine.getModelRuntime();
	getEventService = () => this.eventService;
	setEventService = (service: SessionService["eventService"]) => {
		this.eventService = service;
	};
	emitEvent = (sessionId: string, event: SessionEvent) => this.eventService.emit(sessionId, event);
	requireSession = (sessionId: string) => {
		const entry = this.registry.get(sessionId);
		if (!entry) throw new Error(`Session not found: ${sessionId}`);
		return entry;
	};
	toMetaOrThrow = (sessionId: string) => this.registry.toMeta(this.requireSession(sessionId));
	registerAskGate = (sessionId: string, gate: AskGate) => {
		const gates = this.askGates.get(sessionId) ?? new Set<AskGate>();
		gates.add(gate);
		this.askGates.set(sessionId, gates);
	};
	countPendingAsks = (sessionId: string): number => this.pendingAsks.get(sessionId)?.size ?? 0;
	dispatchAskRequest = (req: AskRequest): boolean => {
		if (this.askHandlers.size === 0) return false;
		const set = this.pendingAsks.get(req.sessionId) ?? new Set<string>();
		set.add(req.id);
		this.pendingAsks.set(req.sessionId, set);
		for (const handler of this.askHandlers) handler(req);
		return true;
	};
	private notify<T>(handlers: Set<(value: T) => void>, value: T): void {
		for (const handler of handlers) {
			try {
				handler(value);
			} catch {
				/* isolate observer failures */
			}
		}
	}
	private subscribe<T>(handlers: Set<(value: T) => void>, handler: (value: T) => void): () => boolean {
		handlers.add(handler);
		return () => handlers.delete(handler);
	}
	dispatchAskResolved = (result: AskResolved) => {
		const set = this.pendingAsks.get(result.sessionId);
		set?.delete(result.requestId);
		if (set && set.size === 0) this.pendingAsks.delete(result.sessionId);
		this.notify(this.askResolvedHandlers, result);
	};
	dispatchScheduleUpdated = this.scheduleUpdates.emit;
	onScheduleUpdated = this.scheduleUpdates.subscribe;
	dispatchTrustRequest = (req: TrustRequest) => this.notify(this.trustHandlers, req);
	private dispatchLoginEvent = (payload: LoginEventPayload) => this.notify(this.loginHandlers, payload);
	persistPermissionDecision = (decision: ApprovalDecision) => persistPermissionDecisionOnHost(this, decision);

	getDiagnostics = (options: DiagnosticsOptions = {}) =>
		buildDiagnostics(this.storage, {
			version: options.version ?? "unknown",
			incidentSnapshot: options.incidentSnapshot,
			logTail: options.logTail,
		});
	getStorageRegistry = () => this.storage;
	listProjectFiles = (cwd?: string) => walkProjectFiles(cwd || this.options.defaultCwd || process.cwd());
	private async mutateList<T>(task: Promise<T>): Promise<T> {
		const res = await task;
		this.lifecycle.invalidateListCache();
		return res;
	}
	createSession = (opts: CreateSessionOptions) => this.mutateList(this.construction.createSession(opts));
	openSession = (filePath: string) => this.mutateList(this.construction.openSession(filePath));
	listSessions = (cwd?: string) => this.lifecycle.list(cwd);
	listAllSessions = () => this.lifecycle.listAll();
	findSessionMeta = (sessionId: string) => this.lifecycle.findSessionMeta(sessionId);
	invalidateListCache = () => this.lifecycle.invalidateListCache();
	invalidateSlashCommandCache = (cwd?: string) => this.resources.invalidateSlashCommandCache(cwd);
	listSubagentSessions = (parentSessionId?: string) => listSubagentSessionsOnHost(this, parentSessionId);
	openSubagentSession = (sessionId: string) => openSubagentSessionOnHost(this, sessionId);
	sendSubagentMessage = (...args: SessionsSchemaTypes["sendSubagentMessage"]) =>
		this.control.sendChildMessage(...args, "user");
	stopSubagentSession = (...args: SessionsSchemaTypes["stopSubagentSession"]) =>
		this.control.abort(...args).then(() => undefined);
	archiveSession = async (sessionId: string) => {
		this.archive.archiveSession(sessionId);
		if (this.registry.get(sessionId)) await this.closeSession(sessionId).catch(() => undefined);
		this.lifecycle.invalidateListCache();
	};
	unarchiveSession = async (sessionId: string) => {
		this.archive.unarchiveSession(sessionId);
		this.lifecycle.invalidateListCache();
	};
	listArchivedSessionIds = async () => this.archive.listArchivedSessionIds();
	closeSession = (sessionId: string) => {
		this.pendingAsks.delete(sessionId);
		return closeSessionOnHost(this, sessionId);
	};
	deleteSession = (id: string, file?: string) => deleteSessionOnHost(this, id, file);
	moveSessionToProject = (sessionId: string, sessionFile: string, targetCwd: string) =>
		this.mutateList(moveSessionToProject(makeSessionMoveDeps(this), { sessionId, sessionFile, targetCwd }));
	prompt(
		sessionId: string,
		text: string,
		images?: ImageInput[],
		req?: string | PromptIds,
	): Promise<PromptReceipt> {
		const run =
			req && typeof req === "object"
				? this.control
						.prompt(sessionId, text, images?.length ? images : undefined)
						.then((r) => ({ ...r, ...req }))
				: this.control.prompt(sessionId, text, images, req);
		return this.mutateList(run);
	}
	command = (id: string, name: string, args?: string) =>
		this.mutateList(this.control.command(id, name, args));
	retry = (id: string, reqId: string, expectedUserTs?: number) =>
		this.mutateList(this.control.retry(id, reqId, expectedUserTs));
	abort = (sessionId: string) => this.control.abort(sessionId);
	checkSessionWritable = (sessionId: string) => this.control.checkSessionWritable(sessionId);
	clearQueue = (sessionId: string) => this.control.clearQueue(sessionId);
	getFollowUpMessages = (sessionId: string) => this.control.getFollowUpMessages(sessionId);
	getPendingQueue = (sessionId: string) => this.control.getPendingQueue(sessionId);
	queueAction = (input: QueueActionInput) => this.control.queueAction(input);
	setModel = (id: string, provider: string, modelId: string) =>
		this.mutateList(this.control.setModel(id, provider, modelId));
	setThinkingLevel = (id: string, level: string) => this.mutateList(this.control.setThinkingLevel(id, level));
	compact = (id: string, instructions?: string) => this.mutateList(this.control.compact(id, instructions));
	getStats = (sessionId: string) => this.control.getStats(sessionId);
	getEventRates = () => this.control.getEventRates();
	listActiveSessionRuntime = () => this.control.listActiveSessionRuntime();
	getContextUsage = (sessionId: string) => this.control.getContextUsage(sessionId);
	getContextBreakdown = (sessionId: string) => this.control.getContextBreakdown(sessionId);
	getContextSegment = (sessionId: string, segmentId: string) =>
		this.control.getContextSegment(sessionId, segmentId);
	steerSubagent = (sessionId: string, message: string, mode: "steer" | "followUp" = "steer") =>
		steerSubagentOnHost(this, sessionId, message, mode);
	replySubagentSupervisor = (sessionId: string, requestId: string, message: string) =>
		replySubagentSupervisorOnHost(this, sessionId, requestId, message);
	async setSessionName(sessionId: string, name: string): Promise<void> {
		const entry = this.requireSession(sessionId);
		if (entry.sessionKind === "subagent") throw new Error("Cannot rename a subagent session");
		if (entry.readOnly) throw new Error("Cannot rename a read-only subagent transcript");
		this.sessionEngine.setSessionName(entry.session, name);
		this.lifecycle.invalidateListCache();
	}
	exportSession = (sessionId: string, format: "html" | "jsonl") =>
		this.messageService.exportSession(sessionId, format);
	getSessionMessages = (sessionId: string) => this.messageService.getSessionMessages(sessionId);
	peekSubagentMessages = (filePath: string) => this.messageService.peekSubagentMessages(filePath);
	peekSessionMessages = (sessionId: string, knownMeta?: SessionMeta) =>
		this.messageService.peekSessionMessages(sessionId, knownMeta);
	getTodos = (sessionId: string) => this.messageService.getTodos(sessionId);
	forkSession = (id: string, ref: { entryId?: string; text?: string }) =>
		this.mutateList(this.messageService.forkSession(id, ref));
	recallMessage = (id: string, ref: { entryId?: string; text?: string; timestamp?: number }) =>
		this.mutateList(this.messageService.recallMessage(id, ref));
	appendCustomEntry = (id: string, customType: string, data?: unknown) =>
		this.messageService.appendCustomEntry(id, customType, data);
	listSlashCommands = (sessionId: string) => this.resources.listSlashCommands(sessionId);
	listSlashCommandsForCwd = (cwd?: string) => this.resources.listSlashCommandsForCwd(cwd);
	ensureProjectTrust = (cwd: string) => this.resources.ensureProjectTrust(cwd);
	getProjectTrust = (cwd: string) => readProjectTrustState(this, cwd);
	reviewProjectTrust = (cwd: string) => reviewProjectTrustState(this, cwd);
	listProjectAllowed = (cwd: string) => listProjectAllowed(getAgentDir(), cwd);
	revokeProjectAllowed = (cwd: string, pattern: string) =>
		revokeProjectAllowed(this, getAgentDir(), cwd, pattern);
	getLoadedResources = (sessionId: string) => this.resources.getLoadedResources(sessionId);
	listModels = () => this.modelsService.listModels();
	getSessionPermissionMode = (sessionId: string) => this.sessionPermissions.getMode(sessionId);
	setSessionPermissionMode = (sessionId: string, mode: PermissionMode) => {
		this.sessionPermissions.setMode(sessionId, mode);
		log.info("permission mode", sessionId, { mode });
	};
	getContextManagerConfig = () => getContextManagerConfigOnHost();
	setContextManagerMode = (mode: ContextManagerMode) => setContextManagerModeOnHost(mode);
	getChannelWatchConfig = () => getChannelWatchConfigOnHost();
	setChannelWatchEnabled = (enabled: boolean) => setChannelWatchEnabledOnHost(enabled);
	onEvent = (handler: (sessionId: string, event: SessionEvent) => void) => this.eventService.onEvent(handler);
	onAskRequest = (handler: (req: AskRequest) => void) => this.subscribe(this.askHandlers, handler);
	onAskResolved = (handler: (result: AskResolved) => void) =>
		this.subscribe(this.askResolvedHandlers, handler);
	respondAsk(requestId: string, response: AskResponse, ownerId?: number): boolean {
		for (const gates of this.askGates.values()) {
			for (const gate of gates) {
				if (gate.respond(requestId, response, ownerId)) return true;
			}
		}
		return false;
	}
	listPendingAsks(ownerId?: number): AskRequest[] {
		const out: AskRequest[] = [];
		for (const gates of this.askGates.values()) {
			for (const gate of gates) out.push(...gate.listPending(ownerId));
		}
		return out;
	}
	onTrustRequest = (handler: (req: TrustRequest) => void) => this.subscribe(this.trustHandlers, handler);
	respondTrust = (requestId: string, answer: TrustAnswer) => this.projectTrust.respond(requestId, answer);
	listPendingTrusts = (): TrustRequest[] => this.projectTrust.listPending();
	onLoginEvent = (handler: (payload: LoginEventPayload) => void) =>
		this.subscribe(this.loginHandlers, handler);
	reloadMcpSessions = (cwd?: string) => this.resources.reloadMcpSessions(cwd);
	dispose = () => disposeSessionHost(this);
}

export type { Model };
