import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type {
	ComputeHost,
	ComputeSshConfigHost,
	DroneRuntime,
	LiteratureTranslateInput,
	LiteratureTranslateResult,
} from "@drone/shared";
import { createDefaultComputeExecutor } from "./compute/default-executor";
import type { SshHostEntry } from "./compute/ssh-host-config";
import type { DecisionModelServicePort } from "./decisions/decision-point";
import { createLocalLayaRuntime, type LocalLayaRuntime } from "./decisions/local-laya-runtime";
import type { DiagnosticsServicePort } from "./diagnostics";
import { startHostDispatch } from "./dispatch/host";
import { WaitRelayService } from "./dispatch/wait-relay";
import { attachInquiryHostComposition, attachLocalExecutionRecorder } from "./inquiry-host-composition";
import type { McpServicePort } from "./mcp/service";
import { dailyWorkspaceDir } from "./memory/placement";
import { MemoryStore } from "./memory/store";
import { canonicalProjectId } from "./project-id";
import { createDroneRuntime } from "./runtime";
import type { ApprovalService } from "./services/approvals";
import { BotService, type BotServicePort } from "./services/bots";
import { type ComputeExecutor, ComputeService, type ComputeServicePort } from "./services/compute";
import {
	type ComputeHostAdapter,
	type ComputeRemoteOperation,
	createComputeServiceAdapter,
} from "./services/compute-adapter";
import { attachComputeJobWakeup } from "./services/compute-job-wakeup";
import type { InstitutionalServicePort } from "./services/institutional";
import { ItemsService, type ItemsServicePort } from "./services/items";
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
import type { SessionEngine } from "./session-engine/engine";
import { getAgentDir } from "./session-engine/engine";
import { createLiteratureTranslator } from "./session-engine/literature-translate";
import { SessionService, type SessionServiceOptions } from "./session-service";
import type { SessionServicePort } from "./session-service-port";
import type { LoginServicePort } from "./settings/login";
import type { ModelSettingsServicePort } from "./settings/models";
import type { SettingsServicePort } from "./settings/settings";
import { droneDir, migrateDronePrivateFiles } from "./storage/drone-dir";
import { applyStoredZoteroLocalKey } from "./zotero/local-write";
import type { ZoteroServicePort } from "./zotero/service";

export type { MemoryServicePort } from "./services/memory-port";
export type { SessionServicePort } from "./session-service-port";

export interface BackendServices {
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
	/** Institutional access configuration and session probe boundary. */
	institutional: InstitutionalServicePort;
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
	decisionModel: DecisionModelServicePort;
	localLaya: LocalLayaRuntime;
	/** Pending Jev memory proposals & user-outcome feedback bridge (HarnessHost). */
	decisionFeedback: Pick<SessionService["harness"], "listPendingMemoryProposals" | "resolveDecisionOutcome">;
	/** Renderer-facing projection over the durable B1 compute service. */
	computeAdapter: ComputeHostAdapter;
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

export function resolveWaitCwd(projectDir: string | undefined, fallback: string): string {
	const dir = typeof projectDir === "string" ? projectDir.trim() : "";
	if (dir && !dir.includes("\0") && isAbsolute(dir)) {
		try {
			if (existsSync(dir) && statSync(dir).isDirectory()) return dir;
		} catch {
			/* fall back to default cwd */
		}
	}
	return fallback;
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
	migrateDronePrivateFiles(getAgentDir());
	const memory = new MemoryStore(join(droneDir(getAgentDir()), "memory", "memory.db"));
	const backgroundJobs = createBackgroundJobsService({ agentDir: getAgentDir(), clock: () => new Date() });
	const localLaya = createLocalLayaRuntime({
		agentDir: () => getAgentDir(),
		...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
	});
	runtime.registerDisposable?.({ dispose: () => memory.close() });
	const sessions = new SessionService({
		...options,
		localLaya,
		memory,
		runtime,
		permissions,
		inquiryDir: options.inquiryDir,
		listSshHosts: async (): Promise<SshHostEntry[]> =>
			((await listComputeHosts?.()) ?? [])
				.filter((host) => host.kind !== "local")
				.map((host) => ({
					alias: host.alias,
					displayName: host.displayName,
					kind: host.kind,
					...(host.platform ? { platform: host.platform } : {}),
					status: host.health.status,
				})),
	});
	sessions.harness.setDecisionModel(sessions.decisionModel);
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
	const compute = new ComputeService({
		runtime,
		storage: sessions.getStorageRegistry(),
		...(options.computeAgentDir ? { agentDir: options.computeAgentDir } : {}),
		executor:
			options.computeExecutor ??
			createDefaultComputeExecutor({
				...(options.computeAgentDir ? { agentDir: options.computeAgentDir } : {}),
			}),
		...(options.computePreflight ? { preflight: options.computePreflight } : {}),
	});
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
		});
	listComputeHosts = () => computeAdapter.listHosts();
	sessions.onSshActivity = (event) => {
		void computeAdapter.recordSshActivity?.(event).catch(() => undefined);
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
	let waitRelay!: WaitRelayService;
	const items = new ItemsService({
		bots: sessions.bots,
		sendAnswerCommand: async (item, command) => {
			const existing = item.linkedSessions
				.map((id) => sessions.registry.get(id))
				.find((entry) => entry && !entry.readOnly);
			if (existing) {
				await sessions.prompt(existing.session.sessionId, command);
				return;
			}
			const cwd = options.defaultCwd ?? dailyWorkspaceDir();
			const created = await sessions.createSession({ cwd });
			try {
				await sessions.prompt(created.sessionId, command);
			} finally {
				await sessions.closeSession(created.sessionId).catch(() => undefined);
			}
		},
		sendWaitCommand: async (wait, command) => {
			const existing = sessions.registry.list().find((entry) => !entry.readOnly);
			if (existing) {
				await sessions.prompt(existing.session.sessionId, command);
				return;
			}
			const cwd = resolveWaitCwd(wait.projectDir, options.defaultCwd ?? dailyWorkspaceDir());
			const created = await sessions.createSession({ cwd });
			try {
				await sessions.prompt(created.sessionId, command);
			} finally {
				await sessions.closeSession(created.sessionId).catch(() => undefined);
			}
		},
		triggerWaitNow: (wait) => waitRelay.triggerNow(wait),
		onWaitCancelled: () => {
			void waitRelay.refresh();
		},
		onWaitUpdated: () => {
			void waitRelay.refresh();
		},
	});
	waitRelay = new WaitRelayService({
		bots: sessions.bots,
		broadcastEvent: (topic, payload) => sessions.broadcastPiBotsEvent(topic, payload),
		wakeBot: async (wait, reason) => {
			const cwd = resolveWaitCwd(wait.projectDir, options.defaultCwd ?? dailyWorkspaceDir());
			const created = await sessions.createSession({ cwd });
			try {
				if (reason === "deadline-expired") {
					sessions.broadcastPiBotsEvent("wait.deadline_expired", { waitId: wait.id });
				}
				await sessions.prompt(created.sessionId, `/bot run ${wait.botId} --source schedule ${wait.prompt}`);
			} finally {
				await sessions.closeSession(created.sessionId).catch(() => undefined);
			}
		},
		onFired: (wait) => {
			items.notify({ reason: "wait-triggered", waitId: wait.id });
		},
	});
	sessions.onPiBotsWaitChanged = (payload) => {
		void waitRelay.refresh();
		items.notify({
			reason: "wait-changed",
			...(typeof payload.waitId === "string" ? { waitId: payload.waitId } : {}),
		});
	};
	sessions.onPiBotsWaitTriggered = (payload) => {
		items.notify({
			reason: "wait-triggered",
			...(typeof payload.waitId === "string" ? { waitId: payload.waitId } : {}),
		});
	};
	sessions.onPiBotsItemAnswered = (payload) => {
		items.notify({
			reason: "item-answered",
			...(typeof payload.itemId === "string" ? { itemId: payload.itemId } : {}),
		});
	};
	const detachComputeWaits = attachComputeJobWakeup({ compute, waitRelay });
	if (options.dailyDiscovery !== false) void waitRelay.refresh();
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
		login: sessions.login,
		mcp: sessions.mcp,
		permissions,
		approvals: sessions.approvals,
		sessionPermissions: sessions.sessionPermissions,
		zotero: sessions.zotero,
		institutional: sessions.institutional,
		subagents: sessions.subagents,
		bots: botService,
		items,
		projectTrust: sessions.projectTrust,
		compute,
		backgroundJobs,
		decisionModel: sessions.decisionModel,
		localLaya,
		decisionFeedback: sessions.harness,
		memory: createMemoryServicePort(memory, sessions.harness.piCore),
		computeAdapter,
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
			waitRelay.stop();
			detachComputeWaits();
			detachInquiryComputeEvents();
			await sessions.dispose();
			await localLaya.dispose();
			await compute.dispose();
			await computeAdapter.dispose?.();
			await runtime.dispose();
		},
	};
}
