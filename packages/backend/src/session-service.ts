import { join } from "node:path";
import type {
	AskRequest,
	DroneRuntime,
	LoginEventPayload,
	McpStatus,
	SessionEvent,
	TrustRequest,
} from "@drone/shared";
import type { Model } from "@earendil-works/pi-ai";
import { BotRuntime } from "./bots/runtime";
import type { CapabilityRuntime } from "./capabilities/runtime";
import { createDecisionPoint } from "./decisions/decision-point";
import { createDecisionLandings, type DecisionLandings } from "./decisions/landings";
import { createToolRiskReview } from "./decisions/tool-risk";
import { KnowledgeUiService, type KnowledgeUiServicePort } from "./knowledge/ui";
import { createLogger } from "./log";
import type { McpService } from "./mcp/service";
import { TaskGrantStore } from "./plugins/task-grants";
import type { ProjectResourceLoader } from "./project/trust-loader";
import { addAllowedPattern, addWorkspaceRoot } from "./project/workspace-store";
import type { ApprovalDecision, ApprovalService } from "./services/approvals";
import { DecisionFanout } from "./services/decision-fanout";
import { InstitutionalService } from "./services/institutional";
import type { KnowledgeSessionService } from "./services/knowledge-session";
import type { PackageService } from "./services/packages";
import type { PermissionSettingsService } from "./services/permissions";
import type { ProjectTrustService } from "./services/project-trust";
import { SessionServiceApi } from "./services/session-api";
import { initializeSessionComposition } from "./services/session-composition";
import type { SessionConstructionService } from "./services/session-construction";
import type { SessionControlService } from "./services/session-control";
import type { SessionExtensionsService } from "./services/session-extensions";
import type { SessionLifecycleService } from "./services/session-lifecycle";
import type { SessionMessageService } from "./services/session-messages";
import type { SessionModelsService } from "./services/session-models";
import { SessionPermissionService } from "./services/session-permissions";
import type { SessionResourceService } from "./services/session-resources";
import type { SessionSettingsBoundary } from "./services/session-settings-boundary";
import type { SubagentService } from "./services/subagents";
import { ZoteroService } from "./services/zotero";
import type { AskGate } from "./session/ask-gate";
import { ModelWaitMonitor } from "./session/model-wait";
import { EventRateTracker } from "./session/rates";
import { SessionRecovery } from "./session/recovery";
import {
	combinedSessionDirectory,
	type EventForwarder,
	type RegisteredSession,
	SessionRegistry,
} from "./session/registry";
import { StreamGuard } from "./session/stream-guard";
import { SessionTraces } from "./session/traces";
import { getAgentDir, type ModelRuntime, SessionEngine } from "./session-engine/engine";
import type { SessionExtensionDependencies } from "./session-engine/extensions";
import type { SessionServiceOptions } from "./session-service-options";
import { LoginService } from "./settings/login";
import { ModelSettingsService } from "./settings/models";
import { SettingsService } from "./settings/settings";
import type { StorageRegistry } from "./storage/registry";
import { SubagentPanelService } from "./tools/subagent";
import { createChildRiskReview } from "./tools/subagent/child-gate";

const _log = createLogger("backend");

export type { SessionServiceOptions } from "./session-service-options";

type LoginHandler = (payload: LoginEventPayload) => void;
type AskHandler = (req: AskRequest) => void;
type TrustHandler = (req: TrustRequest) => void;

/**
 * SessionService：组合会话服务的具体实现。不依赖 Electron，
 * 主进程与（未来的）独立 server 均可复用。
 *
 * 领域实现拆在同包模块（各文件单一职责）：
 * - slash-commands.ts     斜杠命令清单（内置/模板/skill/扩展）
 * - session-messages.ts   pi 消息 → SessionMessage 解析与 entryId 配对（fork/recall/回放共用）
 * - package-admin.ts      社区包安装/卸载/搜索 + 会话热重载
 * - project-trust-loader.ts 两阶段项目资源加载 + 信任决策
 * - session-trace.ts      会话事件 trace 生命周期
 */
export class SessionService extends SessionServiceApi {
	readonly runtime!: DroneRuntime;
	readonly knowledge: KnowledgeUiServicePort;
	/** Session-bound knowledge actions exposed through BackendServices. */
	readonly knowledgeSession!: KnowledgeSessionService;
	readonly registry = new SessionRegistry();
	readonly childSessions = new SessionRegistry();
	readonly pluginSessions = combinedSessionDirectory(this.registry, this.childSessions);
	/** Host-issued task authorizations, keyed by live primary session entries. */
	readonly taskGrants = new TaskGrantStore(this.pluginSessions);
	/** Read decisions of live sessions' permission gates, by session id. */
	readonly readChecks = new Map<string, (path: string) => Promise<boolean>>();
	readonly askHandlers = new Set<AskHandler>();
	readonly trustHandlers = new Set<TrustHandler>();
	readonly loginHandlers = new Set<LoginHandler>();
	readonly mcpHandlers = new Set<(cwd: string, status: McpStatus) => void>();
	readonly decisions = new DecisionFanout();
	/** Decision point (small model judgments with deterministic fallbacks); settings via BackendServices. */
	readonly decisionModel = createDecisionPoint({ agentDir: () => getAgentDir() });
	readonly landings: DecisionLandings = createDecisionLandings(this.decisionModel, this);
	readonly liveSubagents = new Map<
		string,
		{
			steer: (message: string, mode?: "steer" | "followUp") => Promise<void>;
			reply: (requestId: string, message: string) => boolean;
		}
	>();
	readonly mcp!: McpService;
	/** Permission settings domain service exposed by the composition root. */
	readonly permissions!: PermissionSettingsService;
	/** Approval registry and host event boundary exposed by the composition root. */
	readonly approvals!: ApprovalService;
	/** Zotero integration status service exposed by the composition root. */
	readonly zotero = new ZoteroService();
	/** Institutional access configuration/status service exposed by the composition root. */
	readonly institutional = new InstitutionalService();
	/** Per-session permission mode boundary; modes stay in memory and reset on close/restart. */
	readonly sessionPermissions = new SessionPermissionService();
	private readonly parentMode = (id: string) => this.sessionPermissions.getMode(id);
	private readonly reviewChildRisk = createChildRiskReview(
		createToolRiskReview(this.decisionModel),
		this.parentMode,
	);
	/** 项目信任决策记录（~/.pi/agent/trust.json，与 CLI 共享）+ 信任请求门控 */
	readonly projectTrust!: ProjectTrustService;
	/** Durable-state inventory used by the metadata-only diagnostics endpoint. */
	/** Durable storage inventory shared with host domain services (compute, diagnostics). */
	readonly storage!: StorageRegistry;
	/** Host-facing subagent boundary; the panel implementation remains private. */
	readonly subagents!: SubagentService;
	readonly capabilityRuntimes = new Map<string, CapabilityRuntime>();
	readonly askGates = new Map<string, Set<AskGate>>();
	readonly traces = new SessionTraces();
	/** Bot catalog (bundled + user + project definitions), main bot, run index and session identity. */
	readonly bots = new BotRuntime({
		bundled: () => this.options.bundledBots,
		isPrimarySession: (sessionId) => this.registry.has(sessionId) && !this.registry.get(sessionId)?.readOnly,
		memory: () => this.options.memory,
		keyProtector: () => this.options.hostKeyProtector,
		keyDir: () => this.options.userDataDir,
		memoryPlacement: () => this.landings.memoryPlacement,
	});
	readonly subagentPanel = new SubagentPanelService({
		discover: (cwd, options) => this.bots.discover(cwd, options),
		runner: {
			bots: this.bots,
			reviewChildRisk: this.reviewChildRisk,
			parentMode: this.parentMode,
			nativeChildren: () => {
				const integration = this.options.desktopIntegration?.nativeRuntime;
				return integration
					? { integration, register: (entry) => this.registerChildSession(entry) }
					: undefined;
			},
			getModelRuntime: () => this.getModelRuntime(),
			getSubagentModel: (agentName) => this.modelSettings.getSubagentModel(agentName),
			traces: this.traces,
			onEvent: (sessionId, event) => this.emitEvent(sessionId, event),
			registerLiveChild: (sessionId, control) => {
				this.liveSubagents.set(sessionId, control);
				return () => {
					if (this.liveSubagents.get(sessionId) === control) this.liveSubagents.delete(sessionId);
				};
			},
		},
		resolveSession: (sessionId) => {
			const entry = this.registry.get(sessionId);
			const gate = this.approvals?.getGate(sessionId);
			if (!entry || !gate) return undefined;
			return {
				session: entry.session,
				cwd: entry.cwd,
				readOnly: entry.readOnly === true,
				projectTrusted: entry.session.settingsManager.isProjectTrusted(),
				gate,
			};
		},
		emit: (sessionId, event) => this.emitEvent(sessionId, event),
		log: createLogger("backend"),
	});
	readonly streamGuard = new StreamGuard();
	readonly recovery = new SessionRecovery();
	readonly modelWait = new ModelWaitMonitor(
		(sessionId, event) => this.emitEvent(sessionId, event),
		(sessionId) => this.abort(sessionId),
	);
	readonly eventRates = new EventRateTracker();
	private eventService!: {
		emit: (sessionId: string, event: SessionEvent) => void;
		onEvent: (handler: (sessionId: string, event: SessionEvent) => void) => () => void;
		clear: () => void;
	};
	messageService!: SessionMessageService;
	control!: SessionControlService;
	modelsService!: SessionModelsService;
	settingsBoundary!: SessionSettingsBoundary;
	resources!: SessionResourceService;
	construction!: SessionConstructionService;
	extensions!: SessionExtensionsService;
	projectLoader!: ProjectResourceLoader;
	/** Session lifecycle and Pi SDK runtime boundary (A3-3). */
	/** Explicit session lifecycle service exposed by createBackend during A3 migration. */
	readonly sessionEngine = new SessionEngine();
	/** Host-owned list/close lifecycle coordination; create/open setup remains here during migration. */
	readonly lifecycle!: SessionLifecycleService;
	/**
	 * Compatibility injection seam for host adapters and SDK fixtures.
	 *
	 * The session engine owns the default runtime, while older integrations
	 * assign this field to provide a faux/native runtime. Keeping the seam on
	 * the façade lets those callers migrate without changing session behavior.
	 */
	/** @deprecated pass a runtime through the session-engine composition root. */
	modelRuntime?: ModelRuntime;
	/** 设置页（provider/模型/凭证配置）服务 */
	readonly settings = new SettingsService(() => this.getModelRuntime());
	/** 用户级模型可见性与子代理模型偏好（独立于 CLI 共用 settings.json）。 */
	readonly models = new ModelSettingsService(join(getAgentDir(), "model-prefs.json"));
	/** provider 交互登录服务（OAuth + api_key 交互，如 Google Vertex），事件经 onLoginEvent 分发 */
	readonly login = new LoginService({
		getRuntime: () => this.getModelRuntime(),
		send: (payload) => this.dispatchLoginEvent(payload),
	});
	/** 社区包管理（安装/卸载 + 会话热重载）；供 BackendServices 直接消费。 */
	readonly packages!: PackageService;

	constructor(readonly options: SessionServiceOptions = {}) {
		super();
		this.knowledge = options.knowledgeFactory?.() ?? new KnowledgeUiService();
		this.bindHost(this);
		initializeSessionComposition(this, options);
	}

	get modelSettings(): ModelSettingsService {
		return this.models;
	}
	/** Compatibility seam retained for tests and host adapters that inject model preferences. */
	get modelPrefs(): ModelSettingsService {
		return this.models;
	}

	/** Running subagent children resolve for plugin capabilities only; the returned function revokes them. */
	registerChildSession(entry: RegisteredSession): () => void {
		this.childSessions.add(entry);
		return () => this.childSessions.delete(entry.session.sessionId);
	}

	sessionExtensionDependencies(): SessionExtensionDependencies {
		return {
			runtime: this.runtime,
			permissionGates: this.options.permissionGates,
			permissionExtension: this.options.permissionExtension,
			harnessContext: this.options.harnessContext,
			harness: this.options.harness,
			subagentPreferBuiltin: this.options.subagentPreferBuiltin,
			webFetch: this.options.webFetch,
			tools: this.options.tools,
			customTools: this.options.customTools,
			desktopIntegration: this.options.desktopIntegration,
			getModelRuntime: () => this.getModelRuntime(),
			bots: this.bots,
			getSubagentModel: (agentName) => this.modelSettings.getSubagentModel(agentName),
			getSubagentThinking: (agentName) => this.modelSettings.getSubagentThinking(agentName),
			knowledgeSpecialistModelLoop: this.options.knowledgeSpecialistModelLoop,
			traces: this.traces,
			onEvent: (sessionId, event) => this.emitEvent(sessionId, event),
			registerLiveChild: (sessionId, control) => {
				this.liveSubagents.set(sessionId, control);
				return () => {
					if (this.liveSubagents.get(sessionId) === control) this.liveSubagents.delete(sessionId);
				};
			},
			registerChildSession: (entry) => this.registerChildSession(entry),
			taskWriteRoots: (sessionId) => (sessionId ? this.taskGrants.writeRoots(sessionId) : undefined),
			registerReadCheck: (sessionId, check) => {
				this.readChecks.set(sessionId, check);
				return () => {
					if (this.readChecks.get(sessionId) === check) this.readChecks.delete(sessionId);
				};
			},
			setMcpStatus: (cwd, status) => this.setMcpStatus(cwd, status),
			// Registers ssh_hosts and lets ssh/bio tools resolve registered host names; the ssh tool's
			// prompt guideline tells the model to call ssh_hosts, so it must be present whenever the host has a registry.
			...(this.options.listSshHosts ? { listSshHosts: this.options.listSshHosts } : {}),
			...(this.options.memory ? { memory: this.options.memory } : {}),
			relatedKnowledge: (cwd, query) => this.knowledge.relatedForMemory(cwd, query, 4),
			onDecision: (sessionId, event) => this.decisions.publish(event, this.registry.get(sessionId)?.cwd),
			reviewToolRisk: createToolRiskReview(this.decisionModel),
			reviewChildRisk: this.reviewChildRisk,
			parentMode: this.parentMode,
			suggestDispatch: this.landings.suggestDispatch,
		};
	}

	onDecision(handler: (event: unknown) => void): () => void {
		return this.decisions.on(handler);
	}

	async getModelRuntime(): Promise<ModelRuntime> {
		return this.modelRuntime ?? this.sessionEngine.getModelRuntime();
	}

	private dispatchLoginEvent(payload: LoginEventPayload): void {
		for (const handler of this.loginHandlers) {
			try {
				handler(payload);
			} catch {
				// 忽略单个处理器异常
			}
		}
	}

	getEventService(): {
		emit: (sessionId: string, event: SessionEvent) => void;
		onEvent: (handler: (sessionId: string, event: SessionEvent) => void) => () => void;
		clear: () => void;
	} {
		return this.eventService;
	}

	setEventService(service: {
		emit: (sessionId: string, event: SessionEvent) => void;
		onEvent: (handler: (sessionId: string, event: SessionEvent) => void) => () => void;
		clear: () => void;
	}): void {
		this.eventService = service;
	}

	emitEvent(sessionId: string, event: SessionEvent): void {
		this.eventService.emit(sessionId, event);
	}

	requireSession(sessionId: string) {
		const entry = this.registry.get(sessionId);
		if (!entry) throw new Error(`Session not found: ${sessionId}`);
		return entry;
	}

	toMetaOrThrow(sessionId: string) {
		const entry = this.registry.get(sessionId);
		if (!entry) throw new Error(`Session not found: ${sessionId}`);
		return this.registry.toMeta(entry);
	}

	registerAskGate(sessionId: string, gate: AskGate): void {
		const gates = this.askGates.get(sessionId) ?? new Set<AskGate>();
		gates.add(gate);
		this.askGates.set(sessionId, gates);
	}

	dispatchAskRequest(req: AskRequest): boolean {
		if (this.askHandlers.size === 0) return false;
		for (const handler of this.askHandlers) handler(req);
		return true;
	}

	dispatchTrustRequest(req: TrustRequest): void {
		for (const handler of this.trustHandlers) {
			try {
				handler(req);
			} catch {
				// Ignore an individual observer failure.
			}
		}
	}

	persistPermissionDecision(decision: ApprovalDecision): void {
		const entry = this.registry.get(decision.sessionId);
		if (!entry) return;
		try {
			const agentDir = getAgentDir();
			if (decision.answer === "allowDir" && decision.meta?.suggestDir)
				addWorkspaceRoot(agentDir, entry.cwd, decision.meta.suggestDir);
			else if (decision.answer === "allowAlways" && decision.meta && !decision.meta.sessionOnly)
				addAllowedPattern(agentDir, entry.cwd, decision.title);
		} catch (error) {
			_log.error("权限决策持久化失败（agent 已放行，本次决策不记忆）", decision.requestId, error);
		}
	}

	reapplyCapabilities(sessionId: string): void {
		const runtime = this.capabilityRuntimes.get(sessionId);
		if (!runtime || !this.registry.get(sessionId)) return;
		const changed = runtime.activate([]);
		_log.info("capability tools reapplied after reload", sessionId, changed.state.footprint);
	}

	/** Runtime status flows through the resource service, which owns the onMcpStatus subscribers. */
	setMcpStatus(cwd: string, status: McpStatus): void {
		this.resources.setMcpStatus(cwd, status);
	}
}

export type { EventForwarder, Model };
