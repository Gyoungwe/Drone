import {
	type DroneRuntime,
	type HarnessUnit,
	type McpStatus,
	type PermissionMode,
	resolveHarnessUnits,
	type SessionEvent,
} from "@drone/shared";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
	EventBus,
	InlineExtension,
	ModelRuntime,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createEventBus, getAgentDir } from "@earendil-works/pi-coding-agent";
import { mainReadableLayers } from "../bots/bot-memory";
import type { SessionBotHost } from "../bots/runtime";
import { makeCapabilityExtension } from "../capabilities/extension";
import type { CapabilityRuntime } from "../capabilities/runtime";
import { type DispatchSuggest, dispatchSuggestionExtension } from "../decisions/bot-dispatch";
import { bundlesPiCore } from "../extensions/bundled";
import type { HarnessHost } from "../extensions/harness-host";
import { answerHarnessModelSettings, type HostModelSettings } from "../extensions/harness-model-settings";
import { makeHandoffCandidatesTool } from "../handoffs/candidates-tool";
import { DeliveryGate } from "../handoffs/delivery-gate";
import { createLogger } from "../log";
import type { MemoryStore } from "../memory/store";
import {
	makePermissionGateExtensions,
	type PermissionConfirm,
	type PermissionModeRef,
} from "../permissions/extension";
import type { PermissionGate } from "../permissions/gate";
import { canonicalProjectId } from "../project-id";
import type { AskGate } from "../session/ask-gate";
import type { ContextInjections } from "../session/context-injections";
import type { SessionTraces } from "../session/traces";
import { makeAskUserTool } from "../tools/ask-user";
import { makeBioDatabaseTool } from "../tools/bio/databases";
import { makeBioExtension } from "../tools/bio/extension";
import { makeEnvRegistryTool } from "../tools/bio/registry-tool";
import { makeBioEnvironmentTool } from "../tools/bio/tool";
import { makeCapabilityLoadTool } from "../tools/capability-load";
import { makeChannelWatchExtension } from "../tools/channel-watch";
import { makeComputeRouteTool } from "../tools/compute-route";
import { makeEvapExtension, reportEvapBatch } from "../tools/context-evaporation";
import { makeDeliverFilesTool } from "../tools/deliver-files";
import { bindToolManifestEvents } from "../tools/manifest";
import { makeRemoteCommandPolicy } from "../tools/remote-command";
import { makeShowImageTool } from "../tools/show-image";
import { makeSshHostsTool, makeSshTool, type SshHostEntry } from "../tools/ssh";
import { makeStatusTool } from "../tools/status";
import { makeSubagentTool } from "../tools/subagent";
import { makeTodoTool } from "../tools/todo";
import { makeTodoReminderExtension } from "../tools/todo-reminder";
import { makeWebFetchTool } from "../tools/webfetch";
import { makeCloudflareAskExtension } from "./cloudflare-ask";
import { makeHarnessContextExtension } from "./harness/context";
import { makeHarnessDeliveryExtension } from "./harness/delivery";
import { makeHarnessGuardExtension } from "./harness/guards";
import { makeMemoryExtension, SUMMARY_SYSTEM_PROMPT } from "./harness/memory";
import { makeHarnessRecallTool } from "./harness/recall";
import { makeTurnContextExtension } from "./harness/turn-context";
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
	/** Host-owned runtime shared with first-party .pi extensions through a versioned event. */
	runtime: DroneRuntime;
	permissionGates?: boolean;
	permissionExtension?: boolean;
	/** Host-owned bounded prompt/checkpoint contract; enabled by default. */
	harnessContext?: boolean;
	harness?: Partial<Record<HarnessUnit, boolean>>;
	subagentPreferBuiltin?: boolean;
	webFetch?: boolean | { allowRanges?: string[] };
	tools?: string[];
	customTools?: ToolDefinition[];
	desktopIntegration?: {
		academicPiRoot?: string;
		additionalExtensionPaths?: string[];
		additionalPromptTemplatePaths?: string[];
	};
	/** Bundled pure Pi extensions; bot children load their read-only entries. */
	extensionHarness?: HarnessHost;
	getModelRuntime: () => Promise<ModelRuntime>;
	getSubagentModel: (agentName: string) => Promise<string | undefined>;
	/** Bot catalog and run index for the subagent tool (bundled definitions, confirmation, identity). */
	bots?: SessionBotHost;
	getSubagentThinking?: (agentName: string) => Promise<ModelThinkingLevel | undefined>;
	/** 设置 › 模型提供商的轻量摘要模型（provider/model）；缺省 = 用会话当前模型做记忆摘要 */
	getSummaryModel?: () => Promise<string | undefined>;
	/** The harness's Jev key and summary model, answered on each session's own bus (T770). */
	harnessModelSettings?: () => Promise<HostModelSettings>;
	traces: SessionTraces;
	onEvent: (sessionId: string, event: SessionEvent) => void;
	registerLiveChild?: (sessionId: string, control: LiveChildControl) => () => void;
	/** Child-only registry for running subagents; never listed, reopened or reloaded. */
	/** Host task grants: approved write directories of a session's current task. */
	taskWriteRoots?: (sessionId: string | undefined) => readonly string[] | undefined;
	/** Per-session read decision published by the permission gate (see PermissionGateOptions). */
	setMcpStatus: (cwd: string, status: McpStatus) => void;
	/** 已登记的远程主机（设置 › 高级 › SSH 主机）；缺省则 ssh 只认 ~/.ssh/config 与直接主机名 */
	listSshHosts?: () => Promise<SshHostEntry[]>;
	/** 观察记忆库（随 recall 单元启用）；缺省不捕获、不注入。 */
	memory?: MemoryStore;
	/** 记忆注入块的会话账本，上下文构成读取（T734）。 */
	contextInjections?: ContextInjections;
	/** Successful agent-made decisions emitted by first-party task/literature extensions. */
	onDecision?: (sessionId: string, event: unknown) => void;
	/** The parent session's mode for its children's fixed irreversible-command list (child-gate.ts). */
	parentMode?: (parentSessionId: string) => PermissionMode;
	/** Decision-model delegation suggestion put into the main session's context (decisions/bot-dispatch.ts). */
	suggestDispatch?: DispatchSuggest;
}

/** SSH and the remote bio probes: remote commands follow the bash rules of the session's mode (T690). */
function remoteTools(deps: SessionExtensionDependencies, gate: PermissionGate): ToolDefinition[] {
	const hosts = deps.listSshHosts ? { hosts: deps.listSshHosts } : {};
	const remote = {
		...hosts,
		policy: makeRemoteCommandPolicy({
			agentDir: getAgentDir(),
			mode: (sessionId) => (sessionId && deps.parentMode?.(sessionId)) || "default",
		}),
		confirm: (title: string, message: string, meta?: { sessionOnly: true }) =>
			gate.confirm(title, message, { kind: "command", ...meta }),
	};
	return [
		makeSshTool(remote) as ToolDefinition,
		...(deps.listSshHosts ? [makeSshHostsTool(deps.listSshHosts)] : []),
		makeBioEnvironmentTool({ ...remote, agentDir: getAgentDir() }) as ToolDefinition,
		makeEnvRegistryTool({ ...remote, agentDir: getAgentDir() }) as ToolDefinition,
	];
}

/** Build host-owned tools once per session. This module is the only place where
 * the lifecycle layer knows how the built-in Drone tools are wired together. */
export function buildSessionCustomTools(
	deps: SessionExtensionDependencies,
	gate: PermissionGate,
	askGate: Pick<AskGate, "ask">,
	capabilities?: CapabilityRuntime,
): ToolDefinition[] {
	const harness = resolveSessionHarnessUnits(deps);
	const tools = [...(deps.customTools ?? [])];
	if (deps.webFetch !== false)
		tools.push(makeWebFetchTool(typeof deps.webFetch === "object" ? deps.webFetch : undefined));
	tools.push(makeAskUserTool({ ask: (request, signal) => askGate.ask(request, signal) }));
	if (capabilities) tools.push(makeCapabilityLoadTool(capabilities));
	// Declaration-only compute routing. It produces a bounded workflow plan;
	// submission remains behind the desktop approval and compute preflight gates.
	tools.push(makeComputeRouteTool());
	tools.push(makeShowImageTool());
	tools.push(makeDeliverFilesTool(deps.bots && new DeliveryGate(deps.bots.handoffs)) as ToolDefinition);
	if (deps.bots) tools.push(makeHandoffCandidatesTool(deps.bots.handoffs, gate) as ToolDefinition);
	tools.push(...remoteTools(deps, gate));
	tools.push(makeBioDatabaseTool() as ToolDefinition);
	// Live status is host-owned; file memory belongs to pi-core, and so does `todo` when it is bundled
	// (a same-named custom tool here would replace its tool in the session).
	const piCore = !!deps.desktopIntegration && bundlesPiCore(deps.extensionHarness?.bundled() ?? []);
	tools.push(makeStatusTool() as ToolDefinition, ...(piCore ? [] : [makeTodoTool() as ToolDefinition]));
	if (harness.recall) {
		tools.push(
			makeHarnessRecallTool({
				recordUnit: (sessionId, unit, action) =>
					deps.traces.recordCustom(sessionId, "harness_unit", { unit, action }),
			}),
		);
	}
	if (deps.subagentPreferBuiltin !== false) {
		tools.push(
			makeSubagentTool({
				...(deps.extensionHarness ? { extensionHarness: deps.extensionHarness } : {}),
				getModelRuntime: deps.getModelRuntime,
				getSubagentModel: deps.getSubagentModel,
				...(deps.bots ? { discover: deps.bots.discover, bots: deps.bots } : {}),
				gate,
				traces: deps.traces,
				onEvent: deps.onEvent,
				registerLiveChild: deps.registerLiveChild,
				parentMode: deps.parentMode,
			}),
		);
	}
	return tools;
}

/**
 * The host's own Pi event bus for one project load, handed to DefaultResourceLoader (`eventBus`).
 * Host listeners attach before any extension loads, so no inline forwarding factory is needed:
 * extensions that ask for the runtime or announce tool manifests during init reach the host directly.
 */
export function createHostEventBus(deps: SessionExtensionDependencies, cwd: string): EventBus {
	const bus = createEventBus();
	bindToolManifestEvents(bus);
	bus.on("drone:runtime/request/v1", () =>
		bus.emit("drone:runtime/v1", { version: 1, runtime: deps.runtime }),
	);
	bus.on("pi-mcp-adapter/status/v1", (payload) => {
		if (payload && typeof payload === "object") deps.setMcpStatus(cwd, payload as McpStatus);
	});
	bus.on("drone:decision-record/v1", (payload) => deps.onDecision?.(cwd, payload));
	if (deps.harnessModelSettings) answerHarnessModelSettings(bus, deps.harnessModelSettings);
	return bus;
}

/** Build the inline extensions attached to a project session. */
export function buildSessionExtensionFactories(
	deps: SessionExtensionDependencies,
	cwd: string,
	confirm: PermissionConfirm | undefined,
	modeRef?: PermissionModeRef,
	capability?: CapabilityRuntime,
): InlineExtension[] {
	const harness = resolveSessionHarnessUnits(deps);
	const factories: InlineExtension[] = [];
	if (capability)
		factories.push(makeCapabilityExtension(capability, deps.desktopIntegration?.academicPiRoot));
	const permission =
		deps.permissionGates !== false && deps.permissionExtension !== false
			? makePermissionGateExtensions(getAgentDir(), {
					projectRoot: cwd,
					confirm,
					getMode: () => modeRef?.current ?? "default",
					manualProjectEdits: () => modeRef?.manualProjectEdits === true,
					taskWriteRoots: deps.taskWriteRoots,
				})
			: undefined;
	if (permission) factories.push(permission.gate);
	if (deps.suggestDispatch)
		factories.push(
			dispatchSuggestionExtension(deps.suggestDispatch, cwd, () => modeRef?.current ?? "default"),
		);
	if (harness.context)
		factories.push(
			makeHarnessContextExtension({
				familyPrompt: harness.familyPrompt,
				reportStatus: (sessionId, status) => deps.traces.recordCustom(sessionId, "harness_contract", status),
				report: (sessionId, checkpoint) =>
					deps.traces.recordCustom(sessionId, "harness_checkpoint", checkpoint),
				recordUnit: (sessionId, unit, action, details) =>
					deps.traces.recordCustom(sessionId, "harness_unit", { unit, action, ...details }),
			}),
		);
	if (harness.context)
		factories.push(
			makeTurnContextExtension({
				recordMeta: (sessionId, meta) => deps.traces.recordCustom(sessionId, "turn_meta", meta),
			}),
		);
	if (harness.guard || harness.delivery) {
		const report = (sessionId: string, kind: string, data: unknown) =>
			deps.traces.recordCustom(sessionId, kind, data);
		const recordUnit = (sessionId: string, unit: HarnessUnit, action: string) =>
			deps.traces.recordCustom(sessionId, "harness_unit", { unit, action });
		if (harness.guard) factories.push(makeHarnessGuardExtension({ report, recordUnit }));
		if (harness.delivery)
			factories.push(
				makeHarnessDeliveryExtension({
					report,
					recordUnit,
					review: (sessionId, snapshot) => {
						deps.runtime.knowledge.reviewer?.schedule({
							sessionId,
							snapshot,
							trigger: "milestone-complete",
						});
					},
				}),
			);
	}
	factories.push(
		makeEvapExtension({
			agentDir: getAgentDir(),
			reporter: (sessionId, batch) => {
				reportEvapBatch(sessionId, batch);
				deps.traces.recordCustom(sessionId, "evap_batch", batch);
				const count = batch.snipped + batch.pruned;
				if (count > 0) deps.onEvent(sessionId, { type: "context_evaporated", count });
			},
		}),
	);
	if (harness.recall && deps.memory) {
		// 会话创建时预热模型偏好缓存：摘要时只读内存，不在 agent_end 之后插入一次磁盘 I/O（会改变后台摘要与下一轮的先后）
		const preferencesLoaded = deps.getSummaryModel?.();
		factories.push(
			makeMemoryExtension({
				store: deps.memory,
				projectId: canonicalProjectId(cwd),
				injections: deps.contextInjections,
				...(deps.bots ? { layers: mainReadableLayers(deps.bots) } : {}),
				summarize: async (transcript, model) => {
					if (!model) return "";
					await preferencesLoaded;
					const runtime = await deps.getModelRuntime();
					const response = await runtime.completeSimple(
						(await summaryModel(runtime, deps.getSummaryModel)) ??
							(model as Parameters<ModelRuntime["completeSimple"]>[0]),
						{
							systemPrompt: SUMMARY_SYSTEM_PROMPT,
							messages: [{ role: "user", content: transcript, timestamp: Date.now() }],
						},
						{ maxTokens: 500, maxRetries: 0 },
					);
					return (response.content as Array<{ type: string; text?: string }>)
						.filter((part) => part.type === "text")
						.map((part) => part.text ?? "")
						.join("\n")
						.trim();
				},
			}),
		);
	}
	factories.push(makeChannelWatchExtension({ agentDir: getAgentDir(), cwd }));
	factories.push(makeTodoReminderExtension());
	factories.push(makeBioExtension());
	factories.push(makeCloudflareAskExtension());
	// The loader appends further factories; placeFinalPermissionCheckLast keeps this one last.
	if (permission) factories.push(permission.finalCheck);
	return factories;
}

export function makeCapabilitySessionExtension(
	capabilities: CapabilityRuntime,
	academicRoot?: string,
): InlineExtension {
	return makeCapabilityExtension(capabilities, academicRoot);
}

export { getAgentDir };
