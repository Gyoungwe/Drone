import type {
	ComputeHost,
	ComputeSshConfigHost,
	DroneRuntime,
	LiteratureTranslateInput,
	LiteratureTranslateResult,
} from "@drone/shared";
import { createDefaultComputeExecutor } from "./compute/default-executor";
import { DirectJobs } from "./compute/direct-job";
import { answerDirectJob } from "./compute/direct-request";
import { createBackendRemoteBindingWiring } from "./compute/remote-binding-wiring";
import { createVaultCredentialProvider } from "./compute/ssh-credential-provider";
import type { DiagnosticsServicePort } from "./diagnostics";
import { startHostDispatch } from "./dispatch/host";
import { createHostResourceBriefs, type ResourceBriefServicePort } from "./extensions/harness-briefs";
import { createRemoteWorkspaceResolver } from "./extensions/harness-remote-workspace";
import { type HostLocalEmbedBridge, sharedLocalEmbedBridgeFor } from "./extensions/local-embed-host";
import { attachInquiryHostComposition, attachLocalExecutionRecorder } from "./inquiry-host-composition";
import type { McpServicePort } from "./mcp/service";
import type { LsCompatCompleter } from "./plugins/ls-compat-shim";
import { canonicalProjectId } from "./project-id";
import { createDroneRuntime } from "./runtime";
import type { ApprovalService } from "./services/approvals";
import { createAskUserAutoApplyDeps } from "./services/ask-user-memory-bridge";
import { BotService, type BotServicePort } from "./services/bots";
import { type ComputeExecutor, ComputeService, type ComputeServicePort } from "./services/compute";
import {
	type ComputeHostAdapter,
	type ComputeRemoteOperation,
	createComputeServiceAdapter,
} from "./services/compute-adapter";
import type { ItemsServicePort } from "./services/items";
import { createMemoryServicePort, type MemoryServicePort } from "./services/memory-port";
import {
	type BackgroundJobsServicePort,
	createBackgroundJobsService,
} from "./services/p5-background-jobs-service";
import type { PackageServicePort } from "./services/packages";
import { PermissionSettingsService } from "./services/permissions";
import type { ProjectTrustService } from "./services/project-trust";
import type { SessionLifecycleServicePort } from "./services/session-lifecycle";
import type { SessionPermissionServicePort } from "./services/session-permissions";
import type { SubagentServicePort } from "./services/subagents";
import { composeItemsAndWaits } from "./services/wait-composition";
import type { SessionEngine } from "./session-engine/engine";
import { getAgentDir } from "./session-engine/engine";
import { createLiteratureTranslator } from "./session-engine/literature-translate";
import { createHostLsCompatCompleter } from "./session-engine/ls-compat-completer";
import { type SummaryCompletion, summaryCompleter } from "./session-engine/summary-model";
import { SessionService, type SessionServiceOptions } from "./session-service";
import type { SessionServicePort } from "./session-service-port";
import type { LoginServicePort } from "./settings/login";
import type { ModelSettingsServicePort } from "./settings/models";
import type { SettingsServicePort } from "./settings/settings";
import { migrateDronePrivateFiles } from "./storage/drone-dir";
import { applyStoredZoteroLocalKey } from "./zotero/local-write";
import type { ZoteroServicePort } from "./zotero/service";

export { resolveWaitCwd } from "./services/wait-composition";
export type { SessionServicePort } from "./session-service-port";

export interface BackendServices {
	directJobs?: DirectJobs;
	/** Harness side of the bundled extensions: keychain logins (never returned) and `pi-knowledge:read`. */
	extensionCredentials: SessionService["harness"]["credentials"];
	knowledgeRead: SessionService["harness"]["knowledge"];
	/** Per-host runtime container; extension bridges must not use process globals. */
	runtime: DroneRuntime;
	/** Host-facing diagnostics boundary; keeps desktop IPC independent of SessionService. */
	diagnostics: DiagnosticsServicePort;
	/** Session lifecycle and compatibility methods during A3 migration. */
	sessions: SessionServicePort;
	/** SDK lifecycle boundary; hosts can migrate session calls without importing Pi SDK types. */
	sessionEngine: SessionEngine;
	/** Session discovery and disposal coordination during the lifecycle migration. */
	lifecycle: SessionLifecycleServicePort;
	/** Community package catalog and package-manager operations. */
	packages: PackageServicePort;
	/** Provider and credential settings service. */
	settings: SettingsServicePort;
	/** User-level model visibility and subagent preferences. */
	models: ModelSettingsServicePort;
	resourceBriefs: ResourceBriefServicePort;
	/** Interactive provider login service. */
	login: LoginServicePort;
	/** MCP configuration and status service. */
	mcp: McpServicePort;
	/** Durable permissions.json settings and rule-probe service. */
	permissions: PermissionSettingsService;
	/** Per-session permission approval registry and host event boundary. */
	approvals: ApprovalService;
	/** In-memory per-session permission mode boundary; resets when a session closes. */
	sessionPermissions: SessionPermissionServicePort;
	/** Zotero integration status service. */
	zotero: ZoteroServicePort;
	/** Session-scoped subagent panel and settings discovery boundary. */
	subagents: SubagentServicePort;
	/** Bot roster, definitions, confirmation and run index (renderer Bots page only). */
	bots: BotServicePort;
	/** B3 Research Items & Waits (reads from @gyoungwe/pi-bots/store, answers via /item answer). */
	items: ItemsServicePort;
	/** Project trust store and interactive trust gate. */
	projectTrust: ProjectTrustService;
	/** Long-running remote compute jobs, persisted independently from sessions. */
	compute: ComputeServicePort;
	/** 观察记忆：按项目目录读状态、开关、清空。 */
	memory: MemoryServicePort;
	/** Per-workspace background jobs settings and daily usage. */
	backgroundJobs: BackgroundJobsServicePort;
	decisionModel?: Omit<NonNullable<SessionService["fastbrain"]>["decisionModel"], "recordOutcome">;
	localLaya?: NonNullable<SessionService["fastbrain"]>["localLaya"];
	localEmbed?: HostLocalEmbedBridge;
	/** Pending pi-core proposals & user-outcome feedback bridge (HarnessHost). */
	decisionFeedback: Pick<SessionService["harness"], "listPendingMemoryProposals" | "resolveDecisionOutcome">;
	/** Injects the daemon's shared memory sync bus & ask_user auto-apply handler into HarnessHost. */
	attachMemorySyncBus?: (syncBus: import("./services/memory-sync-bus").MemorySyncBus) => void;
	/** Renderer-facing projection over the durable B1 compute service. */
	computeAdapter: ComputeHostAdapter;
	onRemoteBindingUpdated?: (
		listener: (event: import("@gyoungwe/drone-contracts/nsh-protocol").RemoteBindingUpdatedEvent) => void,
	) => () => void;
	completeSummary?: SummaryCompletion;
	completeLsPrompt?: LsCompatCompleter;
	/** Lightweight academic selection translation / explanation using 3-tier model fallback. */
	translateLiteratureSelection(input: LiteratureTranslateInput): Promise<LiteratureTranslateResult>;
	dispose(): Promise<void>;
}

export interface BackendOptions extends SessionServiceOptions {
	/** false：只装分派器不启动（测试或不要后台计时器的宿主）。 */
	dailyDiscovery?: boolean;
	/** Inject the renderer-facing host adapter without coupling the composition root to SSH details. */
	compute?: ComputeHostAdapter;
	/** Optional runner used by tests or a host-specific transport integration. */
	computeExecutor?: ComputeExecutor;
	/** Agent directory for compute persistence; defaults to the session engine directory. */
	computeAgentDir?: string;
	/** Approval callback for runner and remote-read operations. Omitted means fail closed. */
	computeAuthorizeRemoteOperation?: (operation: ComputeRemoteOperation) => Promise<void>;
	/** Read-only local OpenSSH host inventory for the desktop host picker. */
	computeSshConfig?: () => Promise<ComputeSshConfigHost[]>;
	/** Optional host-side preflight hook for additional task contract checks. */
	computePreflight?: (
		spec: import("./services/compute-preflight").ComputePreflightJobSpec,
	) => void | Promise<void>;
	/** Optional project research-state root; enables the SQLite inquiry ledger. */
	inquiryDir?: string;
	/** Host-wide root containing one isolated inquiry ledger per project id. */
	projectsDir?: string;
	/** Stable project identity for the inquiry ledger. */
	inquiryProjectId?: string;
	/** Existing v0.19.0 ledger mounted read-only while project ledgers are enabled. */
	legacyInquiryDir?: string;
	renderPdfPages?: import("./extensions/pdf-render-bridge").PdfPageRenderer;
	pdfAllowedRoots?: (sessionCwd: string) => readonly string[];
}

/**
 * Transitional composition root for the v2 migration.
 *
 * The host composes SessionService and the focused service groups directly.
 * Keeping construction here gives desktop and future CLI hosts one place
 * to assemble the runtime. Callers consume the typed service ports
 * rather than the concrete session implementation.
 */
export function createBackend(options: BackendOptions = {}): BackendServices {
	const runtime = options.runtime ?? createDroneRuntime();
	const permissions = new PermissionSettingsService();
	void applyStoredZoteroLocalKey();
	// The compute host registry is created after sessions; ssh tools read it lazily at execute time.
	let listComputeHosts: (() => Promise<ComputeHost[]>) | null = null;
	let resolveComputeHost:
		| ((aliasOrHost: string) => Promise<import("@drone/compute").HostProfile | undefined>)
		| null = null;
	let computeExecutorRef:
		| (import("./services/compute").ComputeExecutor &
				Partial<import("./compute/ssh-transfer-bridge").SshTransferExecutor>)
		| null = null;
	let remoteBindingRef: ReturnType<typeof createBackendRemoteBindingWiring> | null = null;
	const resolveSessionCwd = async (sessionId: string): Promise<string | undefined> => {
		const live = sessions.registry.get(sessionId);
		if (live?.cwd) return live.cwd;
		const meta = await sessions.findSessionMeta?.(sessionId).catch(() => undefined);
		return meta?.cwd;
	};
	migrateDronePrivateFiles(getAgentDir());
	const backgroundJobs = createBackgroundJobsService({ agentDir: getAgentDir(), clock: () => new Date() });
	const sessions = new SessionService({
		...options,
		onDirectJob: (gate, event) => answerDirectJob(gate, event, compute, directJobs, resolveSessionCwd),
		runtime,
		permissions,
		inquiryDir: options.inquiryDir,
		listSshHosts: (cwd) => remoteBindingRef?.listSshHosts(cwd) ?? Promise.resolve([]),
		sshTransfer: {
			resolveHost: async (aliasOrHost) => (await resolveComputeHost?.(aliasOrHost)) ?? undefined,
			onTransferSucceeded: (info) => remoteBindingRef?.onTransferSucceeded(info),
			executor: {
				uploadFile: async (host, request) => {
					if (!computeExecutorRef?.uploadFile) throw new Error("SSH upload transport unavailable");
					await computeExecutorRef.uploadFile(host, request);
				},
				downloadFile: async (host, request) => {
					if (!computeExecutorRef?.downloadFile) throw new Error("SSH download transport unavailable");
					return await computeExecutorRef.downloadFile(host, request);
				},
			},
		},
	});
	if (options.renderPdfPages)
		sessions.harness.setPdfRender({
			renderPdfPages: options.renderPdfPages,
			allowedRoots: options.pdfAllowedRoots,
		});
	const defaultProjectId = canonicalProjectId(
		options.inquiryProjectId ?? options.defaultCwd ?? process.cwd(),
	);
	attachLocalExecutionRecorder(
		sessions,
		options,
		(event) => sessions.harness.hostEvents.publish("inquiry.local-execution", event),
		(dispose) => runtime.registerDisposable?.({ dispose }),
	);
	const executor =
		options.computeExecutor ??
		createDefaultComputeExecutor({
			...(options.computeAgentDir ? { agentDir: options.computeAgentDir } : {}),
			credentials: createVaultCredentialProvider(sessions.harness.credentials),
		});
	computeExecutorRef = executor;
	const compute = new ComputeService({
		runtime,
		storage: sessions.getStorageRegistry(),
		...(options.computeAgentDir ? { agentDir: options.computeAgentDir } : {}),
		executor,
		...(options.computePreflight ? { preflight: options.computePreflight } : {}),
	});
	resolveComputeHost = async (aliasOrHost) => {
		const direct = await compute.getHost(aliasOrHost);
		if (direct) return direct;
		const hosts = await compute.listHosts();
		return hosts.find((h) => h.alias === aliasOrHost || h.host === aliasOrHost);
	};
	const computeAdapter =
		options.compute ??
		createComputeServiceAdapter({
			service: compute,
			storage: sessions.getStorageRegistry(),
			...(options.computeAgentDir ? { agentDir: options.computeAgentDir } : {}),
			...(options.computeAuthorizeRemoteOperation
				? { authorizeRemoteOperation: options.computeAuthorizeRemoteOperation }
				: {}),
			...(options.computeSshConfig ? { listSshConfig: options.computeSshConfig } : {}),
			resolveSessionCwd,
		});
	listComputeHosts = () => computeAdapter.listHosts();
	const remoteBinding = createBackendRemoteBindingWiring({
		agentDir: options.computeAgentDir ?? getAgentDir(),
		listComputeHosts: () => listComputeHosts?.() ?? Promise.resolve([]),
		listSessionCwds: async () => (await sessions.listAllSessions()).map((m) => m.cwd),
		isProjectTrusted: (cwd) => options.projectTrust === false || sessions.projectTrust.read(cwd).trusted,
		resolveSessionCwd,
		storage: sessions.getStorageRegistry(),
	});
	remoteBindingRef = remoteBinding;
	sessions.harness.setRemoteWorkspaceResolver(
		createRemoteWorkspaceResolver({
			readProjectMeta: (cwd) => remoteBinding.projectSpace.get(cwd),
			listHosts: () => listComputeHosts?.() ?? Promise.resolve([]),
		}),
	);
	sessions.onSshActivity = (event, hostCwd) => {
		void computeAdapter.recordSshActivity?.(event).catch(() => undefined);
		remoteBinding.onSshActivity(event, hostCwd);
	};
	const detachInquiryComputeEvents = attachInquiryHostComposition(
		sessions,
		compute,
		computeAdapter,
		options,
		defaultProjectId,
	);
	if (runtime.compute) {
		runtime.compute.service = compute;
		runtime.compute.adapter = computeAdapter;
	} else {
		runtime.compute = { service: compute, adapter: computeAdapter };
	}
	void computeAdapter.init?.();
	const {
		items,
		waitRelay,
		dispose: disposeWaits,
	} = composeItemsAndWaits({
		sessions,
		compute,
		defaultCwd: options.defaultCwd,
		dailyDiscovery: options.dailyDiscovery,
	});
	const directJobs = new DirectJobs(options.computeAgentDir ?? getAgentDir(), (job) => {
		if (job.state !== "running")
			void waitRelay.emitInternalEvent("compute.job_finished", {
				jobId: job.id,
				hostId: job.hostId,
				status: job.state,
				exitCode: job.exitCode,
				scheduler: "direct",
				finishedAt: Date.now(),
			});
	});
	let botService!: BotService;
	const dispatch = startHostDispatch(sessions, runtime, {
		...options,
		handoffs: {
			get: (id) => botService.handoffs.get(id),
			markHandled: (id) => botService.handoffs.markHandled(id),
		},
	});
	botService = new BotService(
		sessions.bots,
		sessions.models,
		dispatch,
		(cwd) => sessions.projectTrust.store.get(cwd) ?? options.projectTrust === false,
	);
	const localEmbed = sharedLocalEmbedBridgeFor(sessions.fastbrain);
	sessions.harness.localEmbed = localEmbed;
	const resolveUnifiedSummaryModel = async () =>
		(await sessions.models.getSummaryModel())?.trim() ||
		(await sessions.models.getTranslationModel())?.trim() ||
		undefined;
	return {
		extensionCredentials: sessions.harness.credentials,
		knowledgeRead: sessions.harness.knowledge,
		runtime,
		diagnostics: { getDiagnostics: (diagnosticsOptions) => sessions.getDiagnostics(diagnosticsOptions) },
		sessions,
		sessionEngine: sessions.sessionEngine,
		lifecycle: sessions.lifecycle,
		packages: sessions.packages,
		settings: sessions.settings,
		models: sessions.models,
		resourceBriefs: createHostResourceBriefs({
			bundled: () => sessions.harness.bundled(),
			getModelRuntime: () => sessions.getModelRuntime(),
			getSummaryModel: resolveUnifiedSummaryModel,
		}),
		login: sessions.login,
		mcp: sessions.mcp,
		permissions,
		approvals: sessions.approvals,
		sessionPermissions: sessions.sessionPermissions,
		zotero: sessions.zotero,
		subagents: sessions.subagents,
		bots: botService,
		items,
		directJobs,
		projectTrust: sessions.projectTrust,
		compute,
		backgroundJobs,
		decisionModel: sessions.fastbrain?.decisionModel,
		localLaya: sessions.fastbrain?.localLaya,
		localEmbed,
		decisionFeedback: sessions.harness,
		attachMemorySyncBus: (syncBus) => {
			sessions.harness.setMemorySyncBus(syncBus);
			sessions.harness.setAskUserMemory(
				createAskUserAutoApplyDeps({ agentDir: getAgentDir(), piCore: sessions.harness.piCore, syncBus }),
			);
		},
		memory: createMemoryServicePort(sessions.harness.piCore, { agentDir: () => getAgentDir() }),
		computeAdapter,
		onRemoteBindingUpdated: remoteBinding.onRemoteBindingUpdated,
		completeSummary: summaryCompleter(() => sessions.getModelRuntime(), resolveUnifiedSummaryModel),
		completeLsPrompt: createHostLsCompatCompleter(sessions),
		translateLiteratureSelection: createLiteratureTranslator({
			getRuntime: () => sessions.getModelRuntime(),
			getTranslationModelRef: () => sessions.models.getTranslationModel(),
			getSummaryModelRef: () => sessions.models.getSummaryModel(),
			getPrimaryModelRef: async () => {
				const m = sessions.registry.list().find((e) => e.session.model)?.session.model;
				return m ? `${m.provider}/${m.id}` : null;
			},
		}),
		dispose: async () => {
			disposeWaits();
			directJobs.close();
			detachInquiryComputeEvents();
			await sessions.harness.knowledge.dispose().catch(() => undefined);
			sessions.harness.disposeMemoryVectorCache();
			await sessions.dispose();
			await localEmbed.dispose();
			await sessions.fastbrain?.localLaya.dispose();
			await compute.dispose();
			await computeAdapter.dispose?.();
			await runtime.dispose();
		},
	};
}
