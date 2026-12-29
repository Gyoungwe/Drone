import type { AskRequest, AskResolved, CreateSessionOptions, SessionEvent, SessionMeta } from "@drone/shared";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type {
	AgentSession,
	CreateAgentSessionOptions,
	CreateAgentSessionResult,
} from "@earendil-works/pi-coding-agent";
import { agentWorkRoot } from "@gyoungwe/drone-contracts";
import type { ScheduleUpdatedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { PermissionConfirm } from "@gyoungwe/drone-contracts/permissions";
import { MAIN_BOT_ID } from "../bots/catalog";
import { makeHarnessExtension } from "../extensions/harness";
import type { HarnessHost } from "../extensions/harness-host";
import { createLogger } from "../log";
import type { ProjectResourceLoader } from "../project/trust-loader";
import { AskGate } from "../session/ask-gate";
import { observeInbox, restorableInbox } from "../session/durable-inbox";
import { createSessionExtensionDiagnostics } from "../session/extension-errors";
import { bindToolIntentJournal, createSessionCausalityContext } from "../session/intent-binding";
import {
	AUTO_RESUME_WINDOW_MS,
	type InterruptedToolCall,
	repairInterruptedToolCalls,
	shouldAutoResume,
} from "../session/interrupted-tools";
import { autoNameSession } from "../session/naming";
import type { PendingQueueCoordinator } from "../session/pending-queue";
import type { SessionRegistry } from "../session/registry";
import type { SessionTraces } from "../session/traces";
import { makeUiContext } from "../session/ui-context";
import { normalizeAntigravityProviderId } from "../session-engine/antigravity-cli-login";
import { excludedBuiltinTools } from "../session-engine/builtin-tools";
import { getAgentDir, type ModelRuntime, type SessionEngine } from "../session-engine/engine";
import { buildSessionCustomTools, type SessionExtensionDependencies } from "../session-engine/extensions";
import { builtinMcp } from "../session-engine/mcp-config";
import { type EventBus, TOOL_SEARCH_TOOL_NAME } from "../session-engine/sdk";
import type { SessionServiceOptions } from "../session-service";
import type { StorageRegistry } from "../storage/registry";
import { globalToolManifest, ToolManifest } from "../tools/manifest";
import { isSubagentSessionPath } from "../tools/subagent/runner";
import type { ApprovalService } from "./approvals";
import { buildMainCalendarExtension } from "./session-calendar";
import {
	applyMainBotInitialTools,
	createMainSessionToolsOverride,
	MAIN_SESSION_DEFAULT_TOOL_MODIFIERS,
	MAIN_SESSION_RETIRED_TOOLS,
	mainSessionCoreExtensions,
	resolveMainBotSkillsOverride,
} from "./session-codemode-and-tools";
import { capturedPackageVersions, type SessionPackageVersions } from "./session-package-versions";
import type { SessionPermissionService } from "./session-permissions";
import { createDroneToolSearchExtension } from "./tool-search-wrapper";

const log = createLogger("backend");

export interface SessionConstructionHost {
	readonly options: SessionServiceOptions;
	readonly sessionEngine: SessionEngine;
	readonly registry: SessionRegistry;
	readonly approvals: ApprovalService;
	readonly sessionPermissions: SessionPermissionService;
	readonly sessionTools: Map<string, ToolManifest>;
	readonly askGates?: Map<string, Set<AskGate>>;
	readonly activeEventBuses?: Set<EventBus>;
	readonly traces: SessionTraces;
	readonly pendingQueue?: PendingQueueCoordinator<AgentSession>;
	readonly storage: Pick<StorageRegistry, "registerDiscoveredRoot">;
	readonly projectLoader: ProjectResourceLoader;
	readonly packageVersions: SessionPackageVersions;
	readonly harness: HarnessHost;
	getModelRuntime(): Promise<ModelRuntime>;
	sessionExtensionDependencies(): SessionExtensionDependencies;
	registerAskGate(sessionId: string, gate: AskGate): void;
	dispatchAskRequest(req: AskRequest): boolean;
	dispatchAskResolved?(result: AskResolved): void;
	dispatchScheduleUpdated?(event: ScheduleUpdatedEvent): void;
	emitEvent(sessionId: string, event: SessionEvent): void;
	toMetaOrThrow(sessionId: string): SessionMeta;
	resumeInterrupted?(session: AgentSession, calls: InterruptedToolCall[]): Promise<unknown>;
	flushParentWakeups?(sessionId: string): Promise<void>;
	reloadMcpSessions?(cwd?: string): Promise<void>;
}

export class SessionConstructionService {
	constructor(private readonly host: SessionConstructionHost) {}

	async createSession(options: CreateSessionOptions): Promise<SessionMeta> {
		const runtime = await this.host.getModelRuntime();
		const cwd = options.cwd || this.host.options.defaultCwd || process.cwd();
		const provider = options.provider ? normalizeAntigravityProviderId(options.provider) : undefined;
		const model = provider && options.modelId ? runtime.getModel(provider, options.modelId) : undefined;
		return this.host.packageVersions.withSelection(async () => {
			const session = await this.construct(cwd, false, (shared) =>
				this.host.sessionEngine.create(
					cwd,
					{
						...shared,
						model,
						thinkingLevel: options.thinkingLevel as ThinkingLevel | undefined,
						tools: this.host.options.tools ?? shared.tools,
					},
					runtime,
				),
			);
			const initialBotId = options.initialBotId?.trim();
			if (initialBotId && initialBotId !== MAIN_BOT_ID) {
				await this.host.sessionEngine
					.prompt(session, `/bot use ${initialBotId}`)
					.catch((error: unknown) =>
						log.warn("initialBotId switch failed", session.sessionId, { initialBotId, error: String(error) }),
					);
			} else if (!this.host.options.tools) {
				const extDeps = this.host.sessionExtensionDependencies();
				await applyMainBotInitialTools(session, cwd, extDeps.bots, extDeps.projectTrusted?.(cwd) ?? true);
			}
			log.info("session created", session.sessionId, { cwd, ...(initialBotId ? { initialBotId } : {}) });
			return this.host.toMetaOrThrow(session.sessionId);
		});
	}

	async openSession(filePath: string): Promise<SessionMeta> {
		return this.host.packageVersions.withSelection(async () => {
			const already = this.host.registry.list().find((entry) => entry.session.sessionFile === filePath);
			if (already) return this.host.registry.toMeta(already);
			const runtime = await this.host.getModelRuntime();
			const sessionManager = this.host.sessionEngine.openManager(filePath);
			const cwd = sessionManager.getCwd() || process.cwd();
			const readOnly = isSubagentSessionPath(filePath);
			const interrupted = readOnly ? [] : this.repairInterrupted(filePath, sessionManager);
			const session = await this.construct(cwd, readOnly, (shared) =>
				this.host.sessionEngine.open(filePath, shared, runtime),
			);
			log.info("session opened", session.sessionId, { file: filePath });
			this.resume(session, filePath, readOnly, interrupted);
			return this.host.toMetaOrThrow(session.sessionId);
		});
	}

	private prepare(
		cwd: string,
		readOnly: boolean,
		opts: { excludedSkillNames?: readonly string[]; projectTrusted?: (dir: string) => boolean } = {},
	) {
		const { excludedSkillNames = [], projectTrusted } = opts;
		this.host.storage.registerDiscoveredRoot(
			"project-work",
			agentWorkRoot(cwd),
			"tools/channel-watch",
			"private",
		);
		const gate = this.host.approvals.createGate();
		const askGate = new AskGate(
			(req) => this.host.dispatchAskRequest(req),
			(result) => this.host.dispatchAskResolved?.(result),
		);
		const confirm: PermissionConfirm = (...args: [...Parameters<PermissionConfirm>, AbortSignal?]) =>
			gate.confirm(...args);
		const modeRef = this.host.sessionPermissions.createMode();
		const desktop = this.host.options.desktopIntegration;
		const harness = this.host.harness;
		const bundledHarness =
			Boolean(desktop) && harness.bundled().some((pkg) => pkg.name === "@gyoungwe/drone-harness");
		const extensionFactories = [
			createDroneToolSearchExtension(),
			buildMainCalendarExtension(this.host, getAgentDir(), cwd, readOnly),
			...(readOnly
				? []
				: [
						...mainSessionCoreExtensions(),
						builtinMcp,
						makeHarnessExtension(
							{
								...harness.deps(),
								excludedSkillNames,
								capabilityAcquire: {
									agentDir: getAgentDir(),
									defaultCwd: cwd,
									projectTrusted,
									reloadMcpSessions: this.host.reloadMcpSessions,
								},
							},
							"main",
						),
					]),
		];
		return { gate, askGate, confirm, modeRef, extensionFactories, loadHarness: !readOnly && !bundledHarness };
	}

	private async construct(
		cwd: string,
		readOnly: boolean,
		start: (options: CreateAgentSessionOptions) => Promise<CreateAgentSessionResult>,
	): Promise<AgentSession> {
		const agentDir = getAgentDir();
		const deps = this.host.sessionExtensionDependencies();
		const skillsPolicy = readOnly ? undefined : await resolveMainBotSkillsOverride(cwd, deps, agentDir);
		const prepared = this.prepare(cwd, readOnly, {
			excludedSkillNames: skillsPolicy?.excludedSkillNames,
			projectTrusted: deps.projectTrusted,
		});
		let created: AgentSession | undefined;
		let eventBus: EventBus | undefined;
		try {
			const loaded = await this.host.projectLoader.load(cwd, {
				...prepared,
				...(skillsPolicy ? { skillsOverride: skillsPolicy.apply } : {}),
				...(!readOnly && !this.host.options.tools
					? { extensionsOverride: createMainSessionToolsOverride(Boolean(this.host.options.bundledBots)) }
					: {}),
			});
			eventBus = loaded.eventBus;
			const { settingsManager, resourceLoader } = loaded;
			const { session } = await start({
				settingsManager,
				resourceLoader,
				excludeTools: readOnly
					? [...excludedBuiltinTools()]
					: [...excludedBuiltinTools(), ...MAIN_SESSION_RETIRED_TOOLS],
				// On by default; a host `tools` allowlist without it, or the bot runner, leaves it out.
				tools: readOnly ? [`+${TOOL_SEARCH_TOOL_NAME}`] : [...MAIN_SESSION_DEFAULT_TOOL_MODIFIERS],
				customTools: buildSessionCustomTools(deps, {
					cwd,
					getSessionId: () => created?.sessionId,
					bashOptions: {
						commandPrefix: settingsManager.getShellCommandPrefix?.(),
						shellPath: settingsManager.getShellPath?.(),
					},
				}),
			});
			created = session;
			this.host.sessionTools.set(session.sessionId, new ToolManifest(session));
			const pkgVer = capturedPackageVersions(resourceLoader, agentDir);
			await this.register(session, cwd, readOnly, prepared, pkgVer, eventBus);
			return session;
		} catch (error) {
			await this.failedConstruction(error, created, eventBus, prepared.askGate);
			throw error;
		}
	}

	private async register(
		session: AgentSession,
		cwd: string,
		readOnly: boolean,
		{ gate, askGate, modeRef }: ReturnType<SessionConstructionService["prepare"]>,
		packageVersions: ReturnType<typeof capturedPackageVersions>,
		eventBus?: EventBus,
	): Promise<void> {
		const { sessionId } = session;
		gate.bindSession(sessionId);
		askGate.bindSession(sessionId);
		this.host.approvals.register(sessionId, gate);
		this.host.registerAskGate(sessionId, askGate);
		this.host.sessionPermissions.bind(sessionId, modeRef);
		const diagnostics = createSessionExtensionDiagnostics(session, this.host.traces);
		const unsubscribeEvents = this.subscribe(session);
		const registration = {
			session,
			cwd,
			packageVersions,
			readOnly: readOnly || undefined,
			questionGate: askGate,
			...(eventBus ? { eventBus } : {}),
			unsubscribe: () => {
				unsubscribeEvents();
				diagnostics.dispose();
			},
		};
		this.host.registry.add(registration);
		const lifetime = this.host.registry.signalFor(registration);
		lifetime.addEventListener(
			"abort",
			() => this.host.emitEvent(sessionId, { type: "extension_status", key: null, text: null }),
			{ once: true },
		);
		if (!readOnly) await this.host.traces.start(sessionId, session.sessionManager.getSessionDir());
		await session.bindExtensions({
			onError: diagnostics.onError,
			...this.extensionUi(sessionId, lifetime, gate, askGate),
		});
	}

	private extensionUi(
		sessionId: string,
		lifetime: AbortSignal,
		gate: ReturnType<ApprovalService["createGate"]>,
		askGate: AskGate,
	) {
		if (this.host.options.permissionGates === false) return {};
		return {
			uiContext: makeUiContext(
				gate,
				askGate,
				(message, severity) => {
					if (!lifetime.aborted)
						this.host.emitEvent(sessionId, { type: "extension_notification", severity, message });
				},
				(key, text) => {
					if (!lifetime.aborted)
						this.host.emitEvent(sessionId, { type: "extension_status", key, text: text ?? null });
				},
			),
			mode: "rpc" as const,
		};
	}

	private subscribe(session: AgentSession) {
		const causality = createSessionCausalityContext();
		const recordIntent = bindToolIntentJournal(session, this.host.sessionTools.get(session.sessionId), () =>
			causality.current(),
		);
		return session.subscribe((event) => {
			causality.observe(event);
			recordIntent(event);
			autoNameSession(session, event);
			if (event.type === "queue_update" && this.host.pendingQueue) {
				const projected = this.host.pendingQueue.observeSdkQueueUpdate(session.sessionId, event);
				if (projected) {
					observeInbox(session.sessionFile, projected);
					this.host.emitEvent(session.sessionId, projected);
				}
				return;
			}
			observeInbox(session.sessionFile, event);
			if (event.type === "agent_settled") {
				this.host.pendingQueue?.reconcileSettled(session);
				void this.host.flushParentWakeups?.(session.sessionId);
			}
			this.host.emitEvent(session.sessionId, event);
		});
	}

	private repairInterrupted(
		filePath: string,
		manager: ReturnType<SessionEngine["openManager"]>,
	): InterruptedToolCall[] {
		try {
			return repairInterruptedToolCalls(manager as never, (name) => globalToolManifest.replayPolicy(name));
		} catch (error) {
			log.error("interrupted tool repair failed", filePath, { error: String(error) });
			return [];
		}
	}

	private resume(
		session: AgentSession,
		filePath: string,
		readOnly: boolean,
		interrupted: InterruptedToolCall[],
	): void {
		const autoResume = this.host.options.autoResumeInterrupted !== false;
		let resumed: Promise<unknown> = Promise.resolve();
		if (interrupted.length) {
			const calls = interrupted.map(({ toolName: tool, replay, started }) => ({ tool, replay, started }));
			log.info("interrupted tool calls repaired", session.sessionId, { calls });
			const onErr = (error: unknown) =>
				log.error("interrupted tool resume failed", session.sessionId, { error: String(error) });
			if (autoResume && shouldAutoResume(interrupted))
				resumed = this.host.resumeInterrupted?.(session, interrupted)?.catch(onErr) ?? resumed;
		}
		if (readOnly || !autoResume) return;
		const restored = restorableInbox(filePath, AUTO_RESUME_WINDOW_MS);
		if (!restored.length) return;
		log.info("restoring queued messages", session.sessionId, { count: restored.length });
		void resumed.then(async () => {
			for (const item of restored)
				await this.host.sessionEngine
					.prompt(session, item.text, { streamingBehavior: "followUp" })
					.catch((error) =>
						log.error("restored message delivery failed", session.sessionId, { error: String(error) }),
					);
		});
	}

	private async failedConstruction(
		error: unknown,
		session?: AgentSession,
		eventBus?: EventBus,
		askGate?: AskGate,
	): Promise<void> {
		if (eventBus) this.host.activeEventBuses?.delete(eventBus);
		if (!session) return void askGate?.dispose();
		const { sessionId } = session;
		this.host.registry.delete(sessionId);
		this.host.sessionTools.delete(sessionId);
		this.host.approvals.remove(sessionId);
		for (const gate of this.host.askGates?.get(sessionId) ?? []) gate.dispose();
		this.host.askGates?.delete(sessionId);
		askGate?.dispose();
		this.host.sessionPermissions.remove(sessionId);
		const results = await Promise.allSettled([
			this.host.sessionEngine.dispose(session),
			this.host.traces.stop(sessionId),
		]);
		const cleanupErrors = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
		if (cleanupErrors.length)
			throw new AggregateError([error, ...cleanupErrors], "Session creation and cleanup failed");
	}
}
