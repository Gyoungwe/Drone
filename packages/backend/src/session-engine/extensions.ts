import {
	type DroneRuntime,
	type HarnessUnit,
	type PermissionMode,
	resolveHarnessUnits,
	type SessionEvent,
} from "@drone/shared";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ScheduleUpdatedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { PermissionConfirm, PermissionModeRef } from "@gyoungwe/drone-contracts/permissions";
import type { BotHostRuntime } from "../bots/host-runtime";
import type { SshHostEntry } from "../compute/ssh-host-config";
import { answerLabToolsSshTransfer, type SshTransferExecutor } from "../compute/ssh-transfer-bridge";
import type { HarnessHost } from "../extensions/harness-host";
import {
	answerHarnessModelSettings,
	type HarnessSettingsLatest,
	type HostModelSettings,
} from "../extensions/harness-model-settings";
import {
	answerLabToolsRemotePolicy,
	answerLabToolsSshHosts,
	answerLiteratureLookupText,
	answerPiCoreAsk,
	answerSlidesCommand,
	bridgeResearchLedgerUpdated,
} from "../extensions/host-bus-handlers";
import { bridgeHostUiEvents } from "../extensions/host-ui-event-bridges";
import { attachPiBotsHostListeners } from "../extensions/pi-bots-host";
import { createLogger } from "../log";
import type { PermissionGate } from "../permissions/gate";
import { makePermissionGateExtensions } from "../permissions/host-gate";
import { expandPluginSlashCommand } from "../plugins/plugin-slash-commands";
import { getHostPluginSecurityContext, resolveSessionSkillEnvSync } from "../plugins/session-skill-env";
import { redactToolResultEvent } from "../plugins/tool-result-redactor";
import type { ChildBatchMemberRegistration, ChildBatchWakeupMeta } from "../services/child-batch-barrier";
import type { AskGate } from "../session/ask-gate";
import type { SessionRegistry } from "../session/registry";
import type { SessionTraces } from "../session/traces";
import { createScienceViewerTools, getHostSidecarSupervisor } from "../sidecars/viewers/session-tools";
import {
	ChildPermissionContextRegistry,
	childPermissionMode,
} from "../tools/subagent/child-permission-context";
import {
	createBashToolDefinition,
	createEventBus,
	type EventBus,
	getAgentDir,
	type InlineExtension,
	type ModelRuntime,
	type ToolDefinition,
} from "./sdk";

const log = createLogger("session-harness");
const warnedHarnessUnits = new Set<string>();

function resolveSessionHarnessUnits(deps: SessionExtensionDependencies) {
	const resolved = resolveHarnessUnits(deps, process.env.DRONE_HARNESS_DISABLE);
	const unknown = resolved.ignored.filter((name) => !warnedHarnessUnits.has(name));
	if (unknown.length > 0) {
		for (const name of unknown) warnedHarnessUnits.add(name);
		log.warn("ignored unknown harness units", { units: unknown });
	}
}

type LiveChildControl = {
	steer: (message: string, mode?: "steer" | "followUp") => Promise<void>;
	reply: (requestId: string, message: string) => boolean;
};

export interface SessionExtensionDependencies {
	runtime: DroneRuntime;
	permissionGates?: boolean;
	permissionExtension?: boolean;
	harnessContext?: boolean;
	harness?: Partial<Record<HarnessUnit, boolean>>;
	tools?: string[];
	customTools?: ToolDefinition[];
	desktopIntegration?: {
		additionalExtensionPaths?: string[];
		additionalPromptTemplatePaths?: string[];
	};
	extensionHarness?: HarnessHost;
	getModelRuntime: () => Promise<ModelRuntime>;
	getSubagentModel: (agentName: string) => Promise<string | undefined>;
	registerLiveSubagentSession?: (input: {
		session: import("./sdk").AgentSession;
		cwd: string;
		parentSessionId: string;
		botName: string;
		runId: string;
	}) => void | (() => void) | Promise<undefined | (() => void)>;
	sendLiveSubagentMessage?: (
		sessionId: string,
		parentSessionId: string,
		text: string,
		mode: "steer" | "followUp",
		source: "user" | "parent",
	) => Promise<unknown>;
	startLiveSubagentSession?: (sessionId: string, parentSessionId: string, text: string) => Promise<void>;
	stopLiveSubagentSession?: (sessionId: string, parentSessionId: string) => Promise<void>;
	wakeParentSession?: (
		sessionId: string,
		key: string,
		summary: string,
		batchMeta?: ChildBatchWakeupMeta,
	) => Promise<boolean>;
	registerBatchMember?: (input: ChildBatchMemberRegistration) => void;
	recordBatchHeartbeat?: (runId: string) => void;
	registry?: SessionRegistry;
	bots?: BotHostRuntime;
	getSubagentThinking?: (agentName: string) => Promise<ModelThinkingLevel | undefined>;
	harnessModelSettings?: () => Promise<HostModelSettings>;
	harnessSettingsLatest?: HarnessSettingsLatest;
	traces: SessionTraces;
	onEvent: (sessionId: string, event: SessionEvent) => void;
	registerLiveChild?: (sessionId: string, control: LiveChildControl) => () => void;
	listSshHosts?: (cwd?: string) => Promise<SshHostEntry[]>;
	sshTransfer?: {
		resolveHost: (aliasOrHost: string) => Promise<import("@drone/compute").HostProfile | undefined>;
		executor: SshTransferExecutor;
		onTransferSucceeded?: (info: {
			host: string;
			remotePath: string;
			cwd?: string;
			sessionId?: string;
		}) => void;
	};
	onDirectJob?: (gate: PermissionGate, event: unknown) => void;
	parentMode?: (parentSessionId: string) => PermissionMode;
	parentModel?: (parentSessionId: string) => ReturnType<ModelRuntime["getModel"]>;
	projectTrusted?: (cwd: string) => boolean;
	onWaitChanged?: (payload: Record<string, unknown>) => void;
	onWaitTriggered?: (payload: Record<string, unknown>) => void;
	onItemAnswered?: (payload: Record<string, unknown>) => void;
	onScheduleUpdated?: (event: ScheduleUpdatedEvent) => void;
	onSshActivity?: (event: unknown, hostCwd?: string) => void;
	onEventBusCreated?: (cwd: string, bus: EventBus) => void;
}

/** Build host-owned tools once per session (subagent & handoff_candidates are owned by @gyoungwe/pi-bots). */
export function buildSessionCustomTools(
	deps: SessionExtensionDependencies,
	scope?: {
		readonly cwd?: string;
		readonly getSessionId?: () => string | undefined;
		readonly bashOptions?: {
			readonly commandPrefix?: string;
			readonly shellPath?: string;
			readonly operations?: Parameters<typeof createBashToolDefinition>[1] extends infer O
				? O extends { operations?: infer Ops }
					? Ops
					: never
				: never;
		};
	},
): ToolDefinition[] {
	const tools = [...(deps.customTools ?? [])];
	const agentDir = getAgentDir();
	const supervisor = getHostSidecarSupervisor(agentDir);
	if (supervisor && scope?.cwd) {
		tools.push(
			...createScienceViewerTools({
				supervisor,
				cwd: scope.cwd,
				getSessionId: scope.getSessionId ?? (() => undefined),
			}),
		);
	}
	if (scope?.cwd && getHostPluginSecurityContext(agentDir) && !tools.some((t) => t.name === "bash")) {
		const sessionCwd = scope.cwd;
		const bashOpts = scope.bashOptions;
		tools.push(
			createBashToolDefinition(sessionCwd, {
				...(bashOpts?.commandPrefix ? { commandPrefix: bashOpts.commandPrefix } : {}),
				...(bashOpts?.shellPath ? { shellPath: bashOpts.shellPath } : {}),
				...(bashOpts?.operations ? { operations: bashOpts.operations } : {}),
				spawnHook: (ctx) => {
					const resolved = resolveSessionSkillEnvSync(agentDir, sessionCwd);
					if (resolved.injectedCount === 0) return ctx;
					return { ...ctx, env: { ...ctx.env, ...resolved.env } };
				},
			}) as unknown as ToolDefinition,
		);
	}
	return tools;
}

export interface HostEventBusBridge {
	gate?: PermissionGate;
	askGate?: Pick<AskGate, "ask"> & { boundSessionId?: () => string };
	confirm?: PermissionConfirm;
	modeRef?: PermissionModeRef;
}

function attachLabToolsHostBridges(
	bus: EventBus,
	deps: SessionExtensionDependencies,
	cwd: string,
	bridge: HostEventBusBridge | undefined,
	parentMode: (sessionId: string) => PermissionMode,
	childContext: (
		sessionId: string | undefined,
	) => import("../tools/subagent/child-permission-context").ChildPermissionContext | undefined,
): void {
	if (deps.listSshHosts) answerLabToolsSshHosts(bus, deps.listSshHosts, cwd);
	if (deps.sshTransfer) {
		answerLabToolsSshTransfer(bus, {
			agentDir: getAgentDir(),
			defaultCwd: cwd,
			mode: (sessionId) => parentMode(sessionId ?? ""),
			resolveHost: deps.sshTransfer.resolveHost,
			executor: deps.sshTransfer.executor,
			onTransferSucceeded: deps.sshTransfer.onTransferSucceeded,
			expectedSessionId: () => bridge?.askGate?.boundSessionId?.() || undefined,
			allowChildSession: true,
			isReadOnlySession: (sessionId) => Boolean(sessionId && deps.registry?.get(sessionId)?.readOnly),
			confirm: bridge?.confirm,
			childContext,
		});
	}
	const gate = bridge?.gate;
	if (gate) bus.on("pi-lab-tools:direct-job/v1", (event) => deps.onDirectJob?.(gate, event));
	if (deps.onSshActivity) {
		bus.on("pi-lab-tools:ssh-activity/v1", (ev) => {
			deps.onSshActivity?.(ev, cwd);
		});
	}
	answerLabToolsRemotePolicy(bus, {
		agentDir: getAgentDir(),
		mode: (sessionId) => parentMode(sessionId ?? ""),
		expectedSessionId: () => bridge?.askGate?.boundSessionId?.() || undefined,
		allowChildSession: true,
		confirm: bridge?.confirm,
		childContext,
	});
}

/**
 * The host's own Pi event bus for one project load, shared by the main session and all child bot sessions.
 */
export function createHostEventBus(
	deps: SessionExtensionDependencies,
	cwd: string,
	bridge?: HostEventBusBridge,
): EventBus {
	const bus = createEventBus();
	const childContexts = new ChildPermissionContextRegistry();
	const parentMode = (sessionId: string): PermissionMode => {
		const child = childContexts.get(sessionId);
		if (child) return childPermissionMode(child);
		const boundSessionId = bridge?.askGate?.boundSessionId?.();
		if (!boundSessionId || sessionId !== boundSessionId) return "default";
		return bridge?.modeRef?.current ?? deps.parentMode?.(boundSessionId) ?? "default";
	};
	const childContext = (sessionId: string | undefined) => childContexts.get(sessionId);
	if (deps.bots) {
		attachPiBotsHostListeners(bus, {
			bots: deps.bots,
			cwd,
			extensionHarness: deps.extensionHarness,
			getModelRuntime: deps.getModelRuntime,
			getSubagentModel: deps.getSubagentModel,
			gate: bridge?.gate,
			askGate: bridge?.askGate,
			confirm: bridge?.confirm,
			traces: deps.traces,
			parentMode,
			parentModel: deps.parentModel,
			projectTrusted: (targetCwd) => deps.projectTrusted?.(targetCwd) ?? false,
			childContexts,
			onWaitChanged: deps.onWaitChanged,
			onWaitTriggered: deps.onWaitTriggered,
			onItemAnswered: deps.onItemAnswered,
			onScheduleUpdated: deps.onScheduleUpdated,
			registerLiveSubagentSession: deps.registerLiveSubagentSession,
			sendLiveSubagentMessage: deps.sendLiveSubagentMessage,
			startLiveSubagentSession: deps.startLiveSubagentSession,
			stopLiveSubagentSession: deps.stopLiveSubagentSession,
			wakeParentSession: deps.wakeParentSession,
			registerBatchMember: deps.registerBatchMember,
			recordBatchHeartbeat: deps.recordBatchHeartbeat,
			registry: deps.registry,
			emitSessionEvent: deps.onEvent,
			boundSessionId: () => bridge?.askGate?.boundSessionId?.(),
		});
	}
	if (deps.harnessModelSettings)
		answerHarnessModelSettings(bus, deps.harnessModelSettings, deps.harnessSettingsLatest);
	if (bridge?.askGate)
		answerPiCoreAsk(bus, {
			askGate: bridge.askGate,
			allowChildSession: true,
			childContext,
		});
	attachLabToolsHostBridges(bus, deps, cwd, bridge, parentMode, childContext);
	answerLiteratureLookupText(bus, getAgentDir());
	answerSlidesCommand(bus, {
		agentDir: getAgentDir(),
		defaultCwd: cwd,
		expectedSessionId: () => bridge?.askGate?.boundSessionId?.() || undefined,
		isReadOnlySession: (sessionId) => Boolean(sessionId && deps.registry?.get(sessionId)?.readOnly),
		mode: (sessionId) => parentMode(sessionId ?? ""),
		childContext,
	});
	bridgeResearchLedgerUpdated(bus, cwd);
	bridgeHostUiEvents(bus, {
		cwd,
		...(bridge?.askGate?.boundSessionId ? { getSessionId: () => bridge.askGate?.boundSessionId?.() } : {}),
	});
	deps.onEventBusCreated?.(cwd, bus);
	return bus;
}

/** Build the inline extensions attached to a project session. */
export function buildSessionExtensionFactories(
	deps: SessionExtensionDependencies,
	cwd: string,
	confirm: PermissionConfirm | undefined,
	modeRef?: PermissionModeRef,
): InlineExtension[] {
	resolveSessionHarnessUnits(deps);
	const factories: InlineExtension[] = [];
	const permission =
		deps.permissionGates !== false && deps.permissionExtension !== false
			? makePermissionGateExtensions(getAgentDir(), {
					projectRoot: cwd,
					bundled: deps.extensionHarness?.bundled(),
					confirm,
					getMode: () => modeRef?.current ?? "default",
					manualProjectEdits: () => modeRef?.manualProjectEdits === true,
				})
			: undefined;
	if (permission) factories.push(permission.gate);
	const agentDir = getAgentDir();
	factories.push({
		name: "plugin-slash-commands",
		factory: (pi) => {
			pi.on("input", (event) => {
				if (event.source === "extension" || !event.text.trimStart().startsWith("/")) return undefined;
				const reserved = new Set(pi.getCommands().map((c) => c.name.toLowerCase()));
				const expanded = expandPluginSlashCommand(agentDir, cwd, event.text, reserved);
				return expanded ? { action: "transform" as const, text: expanded } : undefined;
			});
		},
	});
	const securityCtx = getHostPluginSecurityContext(agentDir);
	if (securityCtx) {
		const redactor = securityCtx.redactor;
		factories.push({
			name: "plugin-tool-result-redactor",
			factory: (pi) => {
				pi.on("tool_result", (event) => {
					return redactToolResultEvent(event, redactor) as
						| { content?: typeof event.content; details?: unknown }
						| undefined;
				});
			},
		});
	}
	if (permission) factories.push(permission.finalCheck);
	return factories;
}

export { getAgentDir };
