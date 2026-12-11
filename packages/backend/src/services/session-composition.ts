import { join } from "node:path";
import type { ContextManagerMode, PermissionMode } from "@drone/shared";
import type { Api, Model } from "@earendil-works/pi-ai";
import { readChannelWatchEnabled, writeChannelWatchEnabled } from "@gyoungwe/drone-harness/channel";
import { readContextManagerMode, writeContextManagerMode } from "@gyoungwe/drone-harness/evaporation";
import { type HarnessSettingsLatest, readHarnessModelSettings } from "../extensions/harness-model-settings";
import { createLogger } from "../log";
import { McpService } from "../mcp/service";
import { PackageAdmin } from "../packages/admin";
import { ProjectResourceLoader } from "../project/trust-loader";
import { addAllowedPattern } from "../project/workspace-store";
import { createDroneRuntime } from "../runtime";
import { PendingQueueCoordinator } from "../session/pending-queue";
import { getAgentDir } from "../session-engine/engine";
import {
	buildSessionExtensionFactories,
	createHostEventBus,
	type SessionExtensionDependencies,
} from "../session-engine/extensions";
import type { AgentSession, EventBus } from "../session-engine/sdk";
import type { SessionServiceOptions } from "../session-service";
import { createDefaultStorageRegistry } from "../storage/registry";
import { type ApprovalDecision, ApprovalService, projectMemoryPattern } from "./approvals";
import { registerLiveSubagentSession } from "./live-subagent-registration";
import { PermissionSettingsService } from "./permissions";
import { ProjectTrustService } from "./project-trust";
import { readProjectTrustState } from "./project-trust-remedy";
import { SessionArchiveService } from "./session-archive";
import { SessionConstructionService } from "./session-construction";
import { SessionControlService } from "./session-control";
import { SessionEventService } from "./session-events";
import type { SessionHost } from "./session-host";
import { deleteSessionOnHost, SessionLifecycleService } from "./session-lifecycle";
import { SessionMessageService } from "./session-messages";
import { SessionModelsService } from "./session-models";
import { SessionPackageVersions } from "./session-package-versions";
import { SessionResourceService } from "./session-resources";
import { SubagentService } from "./subagents";

export { closeSessionOnHost, deleteSessionOnHost, disposeSessionHost } from "./session-lifecycle";

const log = createLogger("backend");

/** Composition-root initialization kept outside the compatibility façade. */
export function initializeSessionComposition(service: SessionHost, options: SessionServiceOptions): void {
	service.runtime = options.runtime ?? createDroneRuntime();
	service.archive = new SessionArchiveService({
		getGuardState: (sessionId) => {
			const entry = service.registry.get(sessionId);
			const session = entry?.session;
			const queuedCount =
				(session?.getSteeringMessages?.().length ?? 0) + (session?.getFollowUpMessages?.().length ?? 0);
			const pendingApprovalCount = service.approvals
				.listPending()
				.filter((req) => req.sessionId === sessionId).length;
			const gatePending = [...(service.askGates.get(sessionId) ?? [])].reduce(
				(sum, gate) => sum + gate.pendingCount(),
				0,
			);
			return {
				streaming: Boolean(session?.isStreaming),
				compacting: Boolean(session?.isCompacting),
				queuedCount,
				pendingApprovalCount,
				pendingAskCount: Math.max(gatePending, service.countPendingAsks(sessionId)),
			};
		},
	});
	service.lifecycle = new SessionLifecycleService(
		service.registry,
		service.sessionEngine,
		options.defaultCwd,
		(sessionId) => service.archive.isArchived(sessionId),
	);
	service.permissions = options.permissions ?? new PermissionSettingsService();
	service.mcp = new McpService({
		onServerEnabled: (cwd) => service.reloadMcpSessions(cwd),
	});
	// Pi native MCP honours `enabled: false` (ignoring legacy `disabled: true`); rewrite legacy flags
	// once at startup so servers the user turned off (or /zotero-setup registered off) really stay off.
	void service.mcp
		.normalizeLegacyUserConfig()
		.then((changed) => {
			if (changed) log.info("normalized legacy MCP disabled flags", { file: "mcp.json" });
		})
		.catch((error: unknown) => log.warn("MCP config normalization skipped", { error: String(error) }));
	service.approvals = new ApprovalService({
		onDecision: (decision) => service.persistPermissionDecision(decision),
	});
	service.setEventService(
		new SessionEventService({
			runtime: service.runtime,
			streamGuard: service.streamGuard,
			eventRates: service.eventRates,
			modelWait: service.modelWait,
			traces: service.traces,
			sessionTools: service.sessionTools,
			hasSession: (sessionId) => service.registry.has(sessionId),
			abort: (sessionId) => service.abort(sessionId),
			log,
		}),
	);
	service.messageService = new SessionMessageService({
		runtime: service.runtime,
		registry: service.registry,
		sessionEngine: service.sessionEngine,
		listAllSessions: () => service.listAllSessions(),
		openSession: (path) => service.openSession(path),
		requireSession: (id) => service.requireSession(id),
		log,
	});
	service.pendingQueue = new PendingQueueCoordinator<AgentSession>({
		clearQueue: (session) => service.sessionEngine.clearQueue(session),
		steer: (session, text, images) => service.sessionEngine.steer(session, text, images),
		followUp: (session, text, images) => service.sessionEngine.followUp(session, text, images),
		emitEvent: (sessionId, event) => service.emitEvent(sessionId, event),
	});
	service.control = new SessionControlService({
		sessionEngine: service.sessionEngine,
		recovery: service.recovery,
		modelWait: service.modelWait,
		eventRates: service.eventRates,
		registry: service.registry,
		contextInjections: service.contextInjections,
		pendingQueue: service.pendingQueue,
		getModelRuntime: () => service.getModelRuntime(),
		requireSession: (id) => service.requireSession(id),
		emitEvent: (sessionId, event) => service.emitEvent(sessionId, event),
		log,
	});
	service.modelsService = new SessionModelsService({
		settings: service.settings,
		getModelPrefsService: () => service.modelPrefs,
		getModelRuntime: () => service.getModelRuntime(),
	});
	service.subagents = new SubagentService(service.bots, options.defaultCwd);
	service.storage = createDefaultStorageRegistry({
		agentDir: getAgentDir(),
		userDataDir: options.userDataDir,
		knowledgeDir: process.env.DRONE_KNOWLEDGE_DIR,
		inquiryDir: options.inquiryDir,
		inquiryProjectsDir: options.projectsDir,
		legacyInquiryDir: options.legacyInquiryDir,
		logDir: process.env.PI_LOG_DIR,
	});
	service.projectTrust = new ProjectTrustService({
		onRequest: (request) => service.dispatchTrustRequest(request),
	});
	const packageVersions = new SessionPackageVersions(
		service.runtime.scheduler,
		options.defaultCwd || process.cwd(),
	);
	service.packages = new PackageAdmin({
		registry: service.registry,
		defaultCwd: options.defaultCwd,
		traces: service.traces,
		packageVersions,
		isProjectTrusted: (dir) => readProjectTrustState(service, dir).trusted,
		...(options.isBuiltinPackage ? { isBuiltinPackage: options.isBuiltinPackage } : {}),
		...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
	});
	service.projectLoader = new ProjectResourceLoader({
		trustStore: service.projectTrust.store,
		ask: (dir, opts) => service.projectTrust.ask(dir, opts),
		canAsk: () => service.trustHandlers.size > 0,
		buildExtensions: (cwd, confirm, modeRef) =>
			buildSessionExtensionFactories(service.sessionExtensionDependencies(), cwd, confirm, modeRef),
		createEventBus: (cwd, bridge) => createHostEventBus(service.sessionExtensionDependencies(), cwd, bridge),
		projectTrust: options.projectTrust,
		desktopIntegration: options.desktopIntegration,
		bundledExtensions: () => service.harness.bundled(),
	});
	service.construction = new SessionConstructionService({
		options: service.options,
		sessionEngine: service.sessionEngine,
		registry: service.registry,
		approvals: service.approvals,
		sessionPermissions: service.sessionPermissions,
		sessionTools: service.sessionTools,
		askGates: service.askGates,
		activeEventBuses: service.activeEventBuses,
		traces: service.traces,
		pendingQueue: service.pendingQueue,
		storage: service.storage,
		projectLoader: service.projectLoader,
		packageVersions,
		harness: service.harness,
		getModelRuntime: () => service.getModelRuntime(),
		sessionExtensionDependencies: () => service.sessionExtensionDependencies(),
		registerAskGate: (id, gate) => service.registerAskGate(id, gate),
		dispatchAskRequest: (req) => service.dispatchAskRequest(req),
		dispatchAskResolved: (result) => service.dispatchAskResolved(result),
		emitEvent: (id, event) => service.emitEvent(id, event),
		toMetaOrThrow: (id) => service.toMetaOrThrow(id),
		resumeInterrupted: (session, calls) => service.recovery.resumeInterrupted(session, calls),
		flushParentWakeups: (sessionId) => service.control.flushParentWakeups(sessionId),
	});
	service.resources = new SessionResourceService({
		options: service.options,
		registry: service.registry,
		sessionEngine: service.sessionEngine,
		mcp: service.mcp,
		projectLoader: service.projectLoader,
		activeEventBuses: service.activeEventBuses,
		packageVersions,
		requireSession: (id) => service.requireSession(id),
		log,
	});
}

export function getContextManagerConfigOnHost(): { mode: ContextManagerMode } {
	return { mode: readContextManagerMode(getAgentDir()) };
}

export function setContextManagerModeOnHost(mode: ContextManagerMode): void {
	try {
		writeContextManagerMode(getAgentDir(), mode);
	} catch (err) {
		log.error("settings.json 写入失败（contextManager mode 未保存）", err);
		throw err;
	}
	log.info("context manager mode", mode);
}

export function getChannelWatchConfigOnHost(): { enabled: boolean } {
	return { enabled: readChannelWatchEnabled(getAgentDir()) };
}

export function setChannelWatchEnabledOnHost(enabled: boolean): void {
	try {
		writeChannelWatchEnabled(getAgentDir(), enabled);
	} catch (err) {
		log.error("settings.json 写入失败（channel-watch 开关未保存）", err);
		throw err;
	}
	log.info("channel watch enabled", enabled);
}

export function makeSessionMoveDeps(host: SessionHost) {
	return {
		busy: (id: string) => {
			const entry = host.registry.get(id);
			return entry ? entry.session.isStreaming || entry.session.isCompacting : undefined;
		},
		isProjectTrusted: (dir: string) => readProjectTrustState(host, dir).trusted,
		sessionsRoot: join(getAgentDir(), "sessions"),
		forkToCwd: (file: string, cwd: string) => host.sessionEngine.forkToCwd(file, cwd),
		deleteSession: (id: string, file: string) => deleteSessionOnHost(host, id, file),
		log,
	};
}

export function buildSessionExtensionDeps(
	host: SessionHost & {
		readonly activeEventBuses: Set<EventBus>;
		readonly harnessSettingsLatest?: HarnessSettingsLatest;
		onPiBotsWaitChanged?: (payload: Record<string, unknown>) => void;
		onPiBotsWaitTriggered?: (payload: Record<string, unknown>) => void;
		onPiBotsItemAnswered?: (payload: Record<string, unknown>) => void;
		onSshActivity?: (event: unknown) => void;
	},
	parentMode: (id: string) => PermissionMode,
	parentModel: (id: string) => Model<Api> | undefined,
): SessionExtensionDependencies {
	return {
		runtime: host.runtime,
		permissionGates: host.options.permissionGates,
		permissionExtension: host.options.permissionExtension,
		harnessContext: host.options.harnessContext,
		harness: host.options.harness,
		tools: host.options.tools,
		customTools: host.options.customTools,
		desktopIntegration: host.options.desktopIntegration,
		extensionHarness: host.harness,
		getModelRuntime: () => host.getModelRuntime(),
		bots: host.bots,
		getSubagentModel: (agentName) => host.models.getSubagentModel(agentName),
		registerLiveSubagentSession: (input) =>
			registerLiveSubagentSession(
				{
					registry: host.registry,
					sessionTools: host.sessionTools,
					pendingQueue: host.pendingQueue,
					emitEvent: host.emitEvent,
				},
				input,
			),
		sendLiveSubagentMessage: (sessionId, parentSessionId, text, mode, source) =>
			host.control.sendChildMessage(sessionId, parentSessionId, text, mode, source),
		startLiveSubagentSession: (sessionId, parentSessionId, text) =>
			host.control.startChildSession(sessionId, parentSessionId, text),
		stopLiveSubagentSession: (sessionId, parentSessionId) => host.control.abort(sessionId, parentSessionId),
		wakeParentSession: (sessionId, key, summary) => host.control.enqueueParentWakeup(sessionId, key, summary),
		registry: host.registry,
		getSubagentThinking: (agentName) => host.models.getSubagentThinking(agentName),
		getSummaryModel: () => host.models.getSummaryModel(),
		harnessModelSettings: () =>
			readHarnessModelSettings(getAgentDir, () => host.models.getSummaryModel(), {
				localLaya: host.options.localLaya,
				syncLocalLayaProvider: (endpoint) => host.sessionEngine.syncLocalLayaProvider(endpoint),
			}),
		...(host.harnessSettingsLatest ? { harnessSettingsLatest: host.harnessSettingsLatest } : {}),
		traces: host.traces,
		contextInjections: host.contextInjections,
		onEvent: (sessionId, event) => host.emitEvent(sessionId, event),
		registerLiveChild: (sessionId, control) => {
			host.liveSubagents.set(sessionId, control);
			return () => {
				if (host.liveSubagents.get(sessionId) === control) host.liveSubagents.delete(sessionId);
			};
		},
		setMcpStatus: (cwd, status) => host.setMcpStatus(cwd, status),
		...(host.options.listSshHosts ? { listSshHosts: host.options.listSshHosts } : {}),
		...(host.options.memory ? { memory: host.options.memory } : {}),
		parentMode,
		parentModel,
		projectTrusted: (cwd) => host.options.projectTrust === false || host.projectTrust.read(cwd).trusted,
		onWaitChanged: (payload) => host.onPiBotsWaitChanged?.(payload),
		onWaitTriggered: (payload) => host.onPiBotsWaitTriggered?.(payload),
		onItemAnswered: (payload) => host.onPiBotsItemAnswered?.(payload),
		onSshActivity: (event) => host.onSshActivity?.(event),
		onEventBusCreated: (_cwd, bus) => {
			host.activeEventBuses.add(bus);
		},
	};
}

export function persistPermissionDecisionOnHost(host: SessionHost, decision: ApprovalDecision): void {
	const entry = host.registry.get(decision.sessionId);
	if (!entry) return;
	try {
		const pattern = projectMemoryPattern(decision);
		if (pattern) addAllowedPattern(getAgentDir(), entry.cwd, pattern);
	} catch (error) {
		log.error("权限决策持久化失败（agent 已放行，本次决策不记忆）", decision.requestId, error);
	}
}

export async function steerSubagentOnHost(
	host: SessionHost,
	sessionId: string,
	message: string,
	mode: "steer" | "followUp" = "steer",
): Promise<void> {
	const control = host.liveSubagents.get(sessionId);
	if (!control) throw new Error("Subagent is no longer running");
	const text = message.trim();
	if (!text) throw new Error("Steer message cannot be empty");
	if (host.registry.get(sessionId)?.sessionKind === "subagent") {
		throw new Error("Use sendSubagentMessage with the parent session id to control a pi-bots child");
	}
	await control.steer(text, mode);
}

export function replySubagentSupervisorOnHost(
	host: SessionHost,
	sessionId: string,
	requestId: string,
	message: string,
): void {
	const control = host.liveSubagents.get(sessionId);
	if (!control) throw new Error("Subagent is no longer running");
	const text = message.trim();
	if (!text) throw new Error("Supervisor reply cannot be empty");
	if (!control.reply(requestId, text)) throw new Error("Supervisor request is no longer pending");
}
