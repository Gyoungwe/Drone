import { unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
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
import { forgetInbox } from "../session/durable-inbox";
import { sessionSidecarDir } from "../session/intent-journal";
import { TraceRecorder } from "../session/trace";
import { getAgentDir } from "../session-engine/engine";
import {
	buildSessionExtensionFactories,
	createHostEventBus,
	type SessionExtensionDependencies,
} from "../session-engine/extensions";
import type { EventBus } from "../session-engine/sdk";
import type { SessionServiceOptions } from "../session-service";
import { createDefaultStorageRegistry } from "../storage/registry";
import { type ApprovalDecision, ApprovalService, projectMemoryPattern } from "./approvals";
import { PermissionSettingsService } from "./permissions";
import { ProjectTrustService } from "./project-trust";
import { readProjectTrustState } from "./project-trust-remedy";
import { SessionConstructionService } from "./session-construction";
import { SessionControlService } from "./session-control";
import { SessionEventService } from "./session-events";
import type { SessionHost } from "./session-host";
import { SessionLifecycleService } from "./session-lifecycle";
import { SessionMessageService } from "./session-messages";
import { SessionModelsService } from "./session-models";
import { assertDeletableSessionFile } from "./session-move";
import { SessionPackageVersions } from "./session-package-versions";
import { SessionResourceService } from "./session-resources";
import { SubagentService } from "./subagents";

const log = createLogger("backend");

/** Composition-root initialization kept outside the compatibility façade. */
export function initializeSessionComposition(service: SessionHost, options: SessionServiceOptions): void {
	service.runtime = options.runtime ?? createDroneRuntime();
	service.lifecycle = new SessionLifecycleService(
		service.registry,
		service.sessionEngine,
		options.defaultCwd,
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
	service.control = new SessionControlService({
		sessionEngine: service.sessionEngine,
		recovery: service.recovery,
		modelWait: service.modelWait,
		eventRates: service.eventRates,
		registry: service.registry,
		approvals: service.approvals,
		contextInjections: service.contextInjections,
		getModelRuntime: () => service.getModelRuntime(),
		requireSession: (id) => service.requireSession(id),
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

export async function closeSessionOnHost(host: SessionHost, sessionId: string): Promise<void> {
	const entry = host.registry.get(sessionId);
	const sessionFile = entry?.session.sessionFile;
	const eventBus = entry?.eventBus;
	host.registry.revoke(sessionId);
	host.modelWait.cleanup(sessionId);
	await host.lifecycle.close(sessionId, {
		afterEngineDispose: (id: string) => {
			if (sessionFile) forgetInbox(sessionFile);
			host.recovery.forget(id);
			host.approvals.remove(id);
			for (const askGate of host.askGates.get(id) ?? []) askGate.dispose();
			host.askGates.delete(id);
			host.sessionPermissions.remove(id);
			host.sessionTools.delete(id);
			if (eventBus) host.activeEventBuses.delete(eventBus);
			host.streamGuard.cleanup(id);
			host.eventRates.delete(id);
		},
		afterDispose: async (id: string) => {
			await host.traces.stop(id);
			log.info("session closed", id);
		},
	});
}

export async function deleteSessionOnHost(
	host: SessionHost,
	sessionId: string,
	sessionFile?: string,
): Promise<void> {
	const entry = host.registry.get(sessionId);
	const sessionDir = entry?.session.sessionManager.getSessionDir();
	const file = sessionFile ?? entry?.session.sessionManager.getSessionFile();
	if (!file) throw new Error(`Session file not found: ${sessionId}`);
	const agentDir = getAgentDir();
	await assertDeletableSessionFile(file, [join(agentDir, "sessions"), join(agentDir, "sessions-subagents")]);
	if (entry) await host.closeSession(sessionId);
	await unlink(file);
	forgetInbox(file);
	const dir = sessionDir ?? dirname(file);
	await TraceRecorder.removeAll(dir, sessionId);
	const sidecar = sessionSidecarDir(dir);
	const base = basename(file);
	await Promise.all([
		unlink(join(sidecar, `${base}.inbox.json`)).catch(() => undefined),
		unlink(join(sidecar, `${base}.intents.jsonl`)).catch(() => undefined),
	]);
	log.info("session deleted", sessionId);
}

export async function disposeSessionHost(host: SessionHost): Promise<void> {
	host.modelWait.dispose();
	for (const entry of host.registry.list()) {
		if (entry.session.sessionFile) forgetInbox(entry.session.sessionFile);
	}
	await host.registry.disposeAll((session) => host.sessionEngine.dispose(session));
	await host.harness.knowledge.dispose();
	host.getEventService().clear();
	host.approvals.dispose();
	for (const gates of host.askGates.values()) {
		for (const gate of gates) gate.dispose();
	}
	host.askGates.clear();
	host.sessionPermissions.dispose();
	host.askHandlers.clear();
	host.trustHandlers.clear();
	host.askResolvedHandlers.clear();
	host.loginHandlers.clear();
	host.mcpHandlers.clear();
	host.activeEventBuses.clear();
	host.projectTrust.dispose();
	host.traces.disposeAll();
	await host.runtime.dispose();
	log.info("backend disposed");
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
