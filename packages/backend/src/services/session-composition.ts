import { mainGlobalMemoryIndex } from "../bots/bot-memory";
import { createLogger } from "../log";
import { McpService } from "../mcp/service";
import { PackageAdmin } from "../packages/admin";
import { ProjectResourceLoader } from "../project/trust-loader";
import { createDroneRuntime } from "../runtime";
import { projectKnowledgeEvent } from "../session/knowledge-publication";
import { getAgentDir } from "../session-engine/engine";
import { buildSessionExtensionFactories } from "../session-engine/extensions";
import type { SessionServiceOptions } from "../session-service";
import { createDefaultStorageRegistry } from "../storage/registry";
import { ApprovalService } from "./approvals";
import { PermissionSettingsService } from "./permissions";
import { ProjectTrustService } from "./project-trust";
import { SessionConstructionService } from "./session-construction";
import { SessionControlService } from "./session-control";
import { SessionEventService } from "./session-events";
import { SessionExtensionsService } from "./session-extensions";
import type { SessionHost } from "./session-host";
import { SessionLifecycleService } from "./session-lifecycle";
import { SessionMessageService } from "./session-messages";
import { SessionModelsService } from "./session-models";
import { SessionPackageVersions } from "./session-package-versions";
import { SessionResourceService } from "./session-resources";
import { SessionSettingsBoundary } from "./session-settings-boundary";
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
		runtimeBundled: Boolean(options.desktopIntegration?.mcpRuntimePath),
	});
	// pi-mcp-adapter ignores legacy `disabled: true` in ~/.pi/agent/mcp.json; rewrite it as `enabled: false`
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
			projectDelivery: (_sessionId, event) => {
				return service.runtime.knowledge.publication?.projectEvent
					? projectKnowledgeEvent(event, service.runtime, true)
					: event;
			},
			runtime: service.runtime,
			streamGuard: service.streamGuard,
			eventRates: service.eventRates,
			modelWait: service.modelWait,
			traces: service.traces,
			capabilityRuntimes: service.capabilityRuntimes,
			subagentPanel: service.subagentPanel,
			hasSession: (sessionId) => service.registry.has(sessionId),
			abort: (sessionId) => service.abort(sessionId),
			log,
		}),
	);
	service.messageService = new SessionMessageService({
		runtime: service.runtime,
		registry: service.registry,
		sessionEngine: service.sessionEngine,
		subagentPanel: service.subagentPanel,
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
		capabilityRuntimes: service.capabilityRuntimes,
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
	service.settingsBoundary = new SessionSettingsBoundary({
		permissions: service.permissions,
		sessionPermissions: service.sessionPermissions,
		log,
	});
	service.subagents = new SubagentService(service.subagentPanel, options.defaultCwd, service.bots.discover);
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
		onSessionReloaded: (sessionId) => service.reapplyCapabilities(sessionId),
		traces: service.traces,
		packageVersions,
		...(options.isBuiltinPackage ? { isBuiltinPackage: options.isBuiltinPackage } : {}),
	});
	service.projectLoader = new ProjectResourceLoader({
		trustStore: service.projectTrust.store,
		ask: (dir, opts) => service.projectTrust.ask(dir, opts),
		canAsk: () => service.trustHandlers.size > 0,
		buildExtensions: (cwd, confirm, modeRef) =>
			buildSessionExtensionFactories(service.sessionExtensionDependencies(), cwd, confirm, modeRef),
		projectTrust: options.projectTrust,
		desktopIntegration: options.desktopIntegration,
		bundledExtensions: () => service.harness.bundled(),
		globalMemoryIndex: () => mainGlobalMemoryIndex(options.memory),
	});
	service.construction = new SessionConstructionService({
		options: service.options,
		sessionEngine: service.sessionEngine,
		registry: service.registry,
		approvals: service.approvals,
		sessionPermissions: service.sessionPermissions,
		capabilityRuntimes: service.capabilityRuntimes,
		traces: service.traces,
		storage: service.storage,
		projectLoader: service.projectLoader,
		packageVersions,
		harness: service.harness,
		bots: service.bots,
		getModelRuntime: () => service.getModelRuntime(),
		sessionExtensionDependencies: () => service.sessionExtensionDependencies(),
		registerAskGate: (id, gate) => service.registerAskGate(id, gate),
		dispatchAskRequest: (req) => service.dispatchAskRequest(req),
		emitEvent: (id, event) => service.emitEvent(id, event),
		toMetaOrThrow: (id) => service.toMetaOrThrow(id),
		resumeInterrupted: (session, calls) => service.recovery.resumeInterrupted(session, calls),
	});
	service.resources = new SessionResourceService({
		options: service.options,
		registry: service.registry,
		sessionEngine: service.sessionEngine,
		capabilityRuntimes: service.capabilityRuntimes,
		mcp: service.mcp,
		projectLoader: service.projectLoader,
		packageVersions,
		requireSession: (id) => service.requireSession(id),
		reapplyCapabilities: (id) => service.reapplyCapabilities(id),
		log,
	});
	service.extensions = new SessionExtensionsService({
		options: service.options,
		runtime: service.runtime,
		modelSettings: service.modelSettings,
		traces: service.traces,
		contextInjections: service.contextInjections,
		liveSubagents: service.liveSubagents,
		getModelRuntime: () => service.getModelRuntime(),
		emitEvent: (id, event) => service.emitEvent(id, event),
		setMcpStatus: (cwd, status) => service.setMcpStatus(cwd, status),
	});
}
