import { join } from "node:path";
import type { ContextManagerMode, PermissionMode } from "@drone/shared";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { HarnessSettingsLatest } from "../extensions/harness-model-settings";
import { createLogger } from "../log";
import { McpService } from "../mcp/service";
import { withDefaultPackageDeps } from "../packages/defaults";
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
import { createHostLayaSummaryNotifier } from "../session-engine/summary-model";
import type { SessionServiceOptions } from "../session-service";
import {
	readChannelWatchEnabled,
	readContextManagerMode,
	writeChannelWatchEnabled,
	writeContextManagerMode,
} from "../settings/harness";
import { createDefaultStorageRegistry } from "../storage/registry";
import { type ApprovalDecision, ApprovalService, projectMemoryPattern } from "./approvals";
import { registerLiveSubagentSession } from "./live-subagent-registration";
import { PackageService } from "./packages";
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
const reopeningParents = new WeakMap<SessionHost, Map<string, Promise<boolean>>>();

async function ensureParentSessionOpen(host: SessionHost, sessionId: string): Promise<boolean> {
	if (host.registry.get(sessionId)) return true;
	let inFlight = reopeningParents.get(host);
	if (!inFlight) {
		inFlight = new Map();
		reopeningParents.set(host, inFlight);
	}
	let opening = inFlight.get(sessionId);
	if (!opening) {
		opening = (async () => {
			const metas = await host.listAllSessions();
			const meta = metas.find((item) => item.sessionId === sessionId);
			if (!meta?.sessionFile || meta.readOnly || meta.archived || meta.sessionKind === "subagent")
				return false;
			await host.openSession(meta.sessionFile);
			return Boolean(host.registry.get(sessionId));
		})().finally(() => {
			inFlight?.delete(sessionId);
		});
		inFlight.set(sessionId, opening);
	}
	return opening;
}

async function wakeParentSessionOnHost(
	host: SessionHost,
	sessionId: string,
	key: string,
	summary: string,
	batchMeta?: import("./child-batch-barrier").ChildBatchWakeupMeta,
): Promise<boolean> {
	try {
		if (!host.registry.get(sessionId) && !(await ensureParentSessionOpen(host, sessionId))) return false;
		return batchMeta
			? await host.control.enqueueParentWakeup(sessionId, key, summary, batchMeta)
			: await host.control.enqueueParentWakeup(sessionId, key, summary);
	} catch (error) {
		log.error("wake parent session failed", sessionId, error);
		return false;
	}
}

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
		onServerEnabled: (cwd) => service.reloadMcpSessions(cwd).then(() => undefined),
	});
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
			getSession: (sessionId) => service.registry.get(sessionId)?.session,
			abort: (sessionId) => service.abort(sessionId).then(() => undefined),
			onAgentEnd: (sessionId) => {
				service.lifecycle.invalidateListCache();
				void service.resources?.flushPendingReload(sessionId);
			},
			onAgentSettled: createHostLayaSummaryNotifier(service),
			onSessionInfoChanged: () => service.lifecycle.invalidateListCache(),
			log,
		}),
	);
	service.messageService = new SessionMessageService({
		runtime: service.runtime,
		registry: service.registry,
		sessionEngine: service.sessionEngine,
		listAllSessions: () => service.listAllSessions(),
		findSessionMeta: (id) => service.findSessionMeta?.(id) ?? service.lifecycle.findSessionMeta(id),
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
		approvals: service.approvals,
		pendingQueue: service.pendingQueue,
		getModelRuntime: () => service.getModelRuntime(),
		requireSession: (id) => service.requireSession(id),
		emitEvent: (sessionId, event) => service.emitEvent(sessionId, event),
		flushPendingReload: (sessionId) => service.resources.flushPendingReload(sessionId),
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
	service.projectTrust = new ProjectTrustService({ onRequest: (r) => service.dispatchTrustRequest(r) });
	const packageVersions = new SessionPackageVersions(
		service.runtime.scheduler,
		options.defaultCwd || process.cwd(),
	);
	service.packages = new PackageService(
		withDefaultPackageDeps({
			registry: service.registry,
			defaultCwd: options.defaultCwd,
			traces: service.traces,
			packageVersions,
			isProjectTrusted: (dir) => readProjectTrustState(service, dir).trusted,
			...(options.isBuiltinPackage ? { isBuiltinPackage: options.isBuiltinPackage } : {}),
			...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
		}),
	);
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
		dispatchScheduleUpdated: (event) => service.dispatchScheduleUpdated?.(event),
		emitEvent: (id, event) => service.emitEvent(id, event),
		toMetaOrThrow: (id) => service.toMetaOrThrow(id),
		resumeInterrupted: (session, calls) => service.recovery.resumeInterrupted(session, calls),
		flushParentWakeups: (sessionId) => service.control.flushParentWakeups(sessionId),
		reloadMcpSessions: (cwd) => service.reloadMcpSessions(cwd).then(() => undefined),
	});
	service.resources = new SessionResourceService({
		options: service.options,
		registry: service.registry,
		sessionEngine: service.sessionEngine,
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
	writeContextManagerMode(getAgentDir(), mode);
	log.info("context manager mode", mode);
}
export function getChannelWatchConfigOnHost(): { enabled: boolean } {
	return { enabled: readChannelWatchEnabled(getAgentDir()) };
}
export function setChannelWatchEnabledOnHost(enabled: boolean): void {
	writeChannelWatchEnabled(getAgentDir(), enabled);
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
		onSshActivity?: (event: unknown, hostCwd?: string) => void;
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
		stopLiveSubagentSession: (sessionId, parentSessionId) =>
			host.control.abort(sessionId, parentSessionId).then(() => undefined),
		wakeParentSession: (sid, key, summary, meta) => wakeParentSessionOnHost(host, sid, key, summary, meta),
		registerBatchMember: (input) => host.control.registerBatchMember(input),
		recordBatchHeartbeat: (runId) => host.control.recordRunHeartbeat(runId),
		registry: host.registry,
		getSubagentThinking: (agentName) => host.models.getSubagentThinking(agentName),
		harnessModelSettings: async () => ({ summaryModel: await host.models.getSummaryModel() }),
		...(host.harnessSettingsLatest ? { harnessSettingsLatest: host.harnessSettingsLatest } : {}),
		traces: host.traces,
		onEvent: (sessionId, event) => host.emitEvent(sessionId, event),
		registerLiveChild: (sessionId, control) => {
			host.liveSubagents.set(sessionId, control);
			return () => {
				if (host.liveSubagents.get(sessionId) === control) host.liveSubagents.delete(sessionId);
			};
		},
		...(host.options.listSshHosts ? { listSshHosts: host.options.listSshHosts } : {}),
		...(host.options.sshTransfer ? { sshTransfer: host.options.sshTransfer } : {}),
		onDirectJob: host.options.onDirectJob,
		parentMode,
		parentModel,
		projectTrusted: (cwd) => host.options.projectTrust === false || host.projectTrust.read(cwd).trusted,
		onWaitChanged: (payload) => host.onPiBotsWaitChanged?.(payload),
		onWaitTriggered: (payload) => host.onPiBotsWaitTriggered?.(payload),
		onItemAnswered: (payload) => host.onPiBotsItemAnswered?.(payload),
		onScheduleUpdated: (event) => host.dispatchScheduleUpdated?.(event),
		onSshActivity: (event, hostCwd) => host.onSshActivity?.(event, hostCwd),
		onEventBusCreated: (_cwd, bus) => void host.activeEventBuses.add(bus),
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
