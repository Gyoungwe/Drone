import {
	type DroneRuntime,
	type HarnessUnit,
	type McpStatus,
	type PermissionMode,
	resolveHarnessUnits,
	type SessionEvent,
} from "@drone/shared";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	makePermissionGateExtensions,
	type PermissionConfirm,
	type PermissionModeRef,
} from "@gyoungwe/drone-harness";
import type { BotHostRuntime } from "../bots/host-runtime";
import type { SshHostEntry } from "../compute/ssh-host-config";
import type { HarnessHost } from "../extensions/harness-host";
import {
	answerHarnessModelSettings,
	type HarnessSettingsLatest,
	type HostModelSettings,
} from "../extensions/harness-model-settings";
import {
	answerLabToolsRemotePolicy,
	answerLabToolsSshHosts,
	answerPiCoreAsk,
} from "../extensions/host-bus-handlers";
import { attachPiBotsHostListeners } from "../extensions/pi-bots-host";
import { createLogger } from "../log";
import { MCP_STATUS_EVENT } from "../mcp/native-extension";
import type { MemoryStore } from "../memory/store";
import type { PermissionGate } from "../permissions/gate";
import { createProjectSpaceContextExtension } from "../project/project-space-prompt";
import { canonicalProjectId } from "../project-id";
import type { AskGate } from "../session/ask-gate";
import type { ContextInjections } from "../session/context-injections";
import type { SessionRegistry } from "../session/registry";
import type { SessionTraces } from "../session/traces";
import { disableThinkingOptions } from "../settings/provider-probe-error";
import {
	ChildPermissionContextRegistry,
	childPermissionMode,
} from "../tools/subagent/child-permission-context";
import { createAntigravityAcpExtensionFactory } from "./antigravity-acp";
import { loadDurableMemoryBlock } from "./harness/durable-memory-block";
import { makeMemoryExtension, SUMMARY_SYSTEM_PROMPT } from "./harness/memory";
import {
	createEventBus,
	type EventBus,
	getAgentDir,
	type InlineExtension,
	type ModelRuntime,
	type ToolDefinition,
} from "./sdk";
import { summaryModel } from "./summary-model";

const log = createLogger("session-harness");
const warnedHarnessUnits = new Set<string>();

function resolveSessionHarnessUnits(deps: SessionExtensionDependencies) {
	const resolved = resolveHarnessUnits(deps, process.env.DRONE_HARNESS_DISABLE);
	const unknown = resolved.ignored.filter((name) => !warnedHarnessUnits.has(name));
	if (unknown.length > 0) {
		for (const name of unknown) warnedHarnessUnits.add(name);
		log.warn("ignored unknown harness units", { units: unknown });
	}
	return resolved.units;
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
	wakeParentSession?: (sessionId: string, key: string, summary: string) => Promise<boolean>;
	registry?: SessionRegistry;
	bots?: BotHostRuntime;
	getSubagentThinking?: (agentName: string) => Promise<ModelThinkingLevel | undefined>;
	getSummaryModel?: () => Promise<string | undefined>;
	harnessModelSettings?: () => Promise<HostModelSettings>;
	harnessSettingsLatest?: HarnessSettingsLatest;
	traces: SessionTraces;
	onEvent: (sessionId: string, event: SessionEvent) => void;
	registerLiveChild?: (sessionId: string, control: LiveChildControl) => () => void;
	setMcpStatus: (cwd: string, status: McpStatus) => void;
	listSshHosts?: () => Promise<SshHostEntry[]>;
	memory?: MemoryStore;
	contextInjections?: ContextInjections;
	parentMode?: (parentSessionId: string) => PermissionMode;
	parentModel?: (parentSessionId: string) => ReturnType<ModelRuntime["getModel"]>;
	projectTrusted?: (cwd: string) => boolean;
	onWaitChanged?: (payload: Record<string, unknown>) => void;
	onWaitTriggered?: (payload: Record<string, unknown>) => void;
	onItemAnswered?: (payload: Record<string, unknown>) => void;
	onSshActivity?: (event: unknown) => void;
	onEventBusCreated?: (cwd: string, bus: EventBus) => void;
}

/** Build host-owned tools once per session (subagent & handoff_candidates are owned by @gyoungwe/pi-bots). */
export function buildSessionCustomTools(deps: SessionExtensionDependencies): ToolDefinition[] {
	return [...(deps.customTools ?? [])];
}

export interface HostEventBusBridge {
	gate?: PermissionGate;
	askGate?: Pick<AskGate, "ask"> & { boundSessionId?: () => string };
	confirm?: PermissionConfirm;
	modeRef?: PermissionModeRef;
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
	const forwardMcpStatus = (payload: unknown) => {
		if (payload && typeof payload === "object") deps.setMcpStatus(cwd, payload as McpStatus);
	};
	bus.on(MCP_STATUS_EVENT, forwardMcpStatus);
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
			registerLiveSubagentSession: deps.registerLiveSubagentSession,
			sendLiveSubagentMessage: deps.sendLiveSubagentMessage,
			startLiveSubagentSession: deps.startLiveSubagentSession,
			stopLiveSubagentSession: deps.stopLiveSubagentSession,
			wakeParentSession: deps.wakeParentSession,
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
	if (deps.listSshHosts) answerLabToolsSshHosts(bus, deps.listSshHosts);
	if (deps.onSshActivity) {
		bus.on("pi-lab-tools:ssh-activity/v1", (ev) => {
			deps.onSshActivity?.(ev);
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
	deps.onEventBusCreated?.(cwd, bus);
	return bus;
}

function createMemorySummarizer(
	deps: SessionExtensionDependencies,
	preferencesLoaded: Promise<string | undefined> | undefined,
) {
	return async (transcript: string, model: unknown): Promise<string> => {
		if (!model) return "";
		await preferencesLoaded;
		const runtime = await deps.getModelRuntime();
		const targetModel =
			(await summaryModel(runtime, deps.getSummaryModel)) ??
			(model as Parameters<ModelRuntime["completeSimple"]>[0]);
		const response = await runtime.completeSimple(
			targetModel,
			{
				systemPrompt: SUMMARY_SYSTEM_PROMPT,
				messages: [{ role: "user", content: transcript, timestamp: Date.now() }],
			},
			{ maxTokens: 500, maxRetries: 1, ...disableThinkingOptions(targetModel) },
		);
		if (response.stopReason === "error" || response.stopReason === "aborted") return "";
		return (response.content as Array<{ type: string; text?: string }>)
			.filter((part) => part.type === "text")
			.map((part) => part.text ?? "")
			.join("\n")
			.trim();
	};
}

/** Build the inline extensions attached to a project session. */
export function buildSessionExtensionFactories(
	deps: SessionExtensionDependencies,
	cwd: string,
	confirm: PermissionConfirm | undefined,
	modeRef?: PermissionModeRef,
): InlineExtension[] {
	const harness = resolveSessionHarnessUnits(deps);
	const factories: InlineExtension[] = [
		createAntigravityAcpExtensionFactory({ getPermissionMode: () => modeRef?.current ?? "default" }),
		createProjectSpaceContextExtension(cwd, {
			isTrusted: (root) => deps.projectTrusted?.(root) ?? false,
		}),
	];
	const permission =
		deps.permissionGates !== false && deps.permissionExtension !== false
			? makePermissionGateExtensions(getAgentDir(), {
					projectRoot: cwd,
					confirm,
					getMode: () => modeRef?.current ?? "default",
					manualProjectEdits: () => modeRef?.manualProjectEdits === true,
				})
			: undefined;
	if (permission) factories.push(permission.gate);
	if (harness.recall && deps.memory) {
		const preferencesLoaded = deps.getSummaryModel?.();
		const piCore = deps.extensionHarness?.piCore;
		const mainLayers = deps.bots
			? async (): Promise<readonly ("project" | "global")[]> => {
					try {
						const roster = await deps.bots?.readRoster({
							cwd,
							projectTrusted: deps.projectTrusted?.(cwd) ?? true,
						});
						const main = roster?.find((entry) => entry.id === "main");
						if (!main?.memoryAccess) return ["project", "global"];
						const allowed: Array<"project" | "global"> = [];
						if (main.memoryAccess.project !== "off") allowed.push("project");
						if (main.memoryAccess.global !== "off") allowed.push("global");
						return allowed;
					} catch {
						return ["project", "global"];
					}
				}
			: undefined;
		factories.push(
			makeMemoryExtension({
				store: deps.memory,
				projectId: canonicalProjectId(cwd),
				injections: deps.contextInjections,
				...(mainLayers ? { layers: mainLayers } : {}),
				...(piCore
					? {
							durableMemory: (allowedLayers) =>
								loadDurableMemoryBlock({ piCore, cwd, allowedLayers, botId: "main" }),
						}
					: {}),
				summarize: createMemorySummarizer(deps, preferencesLoaded),
			}),
		);
	}
	if (permission) factories.push(permission.finalCheck);
	return factories;
}

export { getAgentDir };
