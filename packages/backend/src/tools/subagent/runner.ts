import { join, resolve, sep } from "node:path";
import type { PermissionMode } from "@drone/shared";
import type { Model } from "@earendil-works/pi-ai";
import type { ScheduleUpdatedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { TaintTrustTier } from "@gyoungwe/drone-contracts/permissions";
import type { BotHostRuntime } from "../../bots/host-runtime";
import { createChildEventBus } from "../../extensions/child-event-bus";
import { makeHarnessExtension } from "../../extensions/harness";
import type { HarnessHost } from "../../extensions/harness-host";
import type { PiBotsDefinition } from "../../extensions/pi-bots-store";
import type { PermissionGate, PermissionRequestMeta } from "../../permissions/gate";
import { makePermissionGateExtensions, placeFinalPermissionCheckLast } from "../../permissions/host-gate";
import type { AskGate } from "../../session/ask-gate";
import { createSessionExtensionDiagnostics } from "../../session/extension-errors";
import type { SessionTraces } from "../../session/traces";
import { makeUiContext } from "../../session/ui-context";

import {
	childSessionHasBash,
	createPluginSecurityExtensions,
	createPluginSkillBashTool,
} from "../../session-engine/plugin-bash-runtime";
import {
	createAgentSession,
	DefaultResourceLoader,
	type EventBus,
	type ExtensionUIContext,
	getAgentDir,
	type ModelRuntime,
} from "../../session-engine/sdk";
import { activateAllowedDeferredTools, childExtensionOptions } from "./child-extensions";
import {
	type BotChildUsageRecord,
	buildChildUsageRecord,
	childInlineCalendarExtension,
	childMcpExtensions,
	childToolDiscoveryExtensions,
	resolveChildEffectiveCapabilities,
	resolveChildSessionTools,
} from "./child-mcp";

export { type BotChildUsageRecord, buildChildUsageRecord };

import {
	buildChildPermissionGateOptions,
	createChildPermissionModeResolver,
	summarizeChildTask,
} from "./child-permission-context";
import { type ChildProjectTrust, createChildSettingsManager } from "./child-settings";
import { createLiveChildSessionControls, type LiveChildSessionHostDependencies } from "./live-child-session";
import { openOrCreateChildSessionManager } from "./resume-session";

export interface SubagentUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	totalTokens: { tokens: number };
}

/** Host handle returned to `@gyoungwe/pi-bots` via `pi-bots:session.spawn/v1`. */
export interface BotChildSessionHandle {
	readonly sessionId: string;
	readonly sessionFile?: string;
	readonly effectiveMode: PermissionMode;
	prompt(text: string): Promise<void>;
	steer(text: string): Promise<void>;
	followUp(text: string): Promise<void>;
	subscribe(listener: (event: unknown) => void): () => void;
	abort(): Promise<void>;
	dispose(): Promise<void> | void;
	getLastAssistantText(): string | undefined;
	getLastStopReason(): string | undefined;
	getLastErrorMessage(): string | undefined;
	getTokenUsage(): number;
	getUsageRecord?(): BotChildUsageRecord | undefined;
}

export interface SpawnBotChildRequest {
	readonly botId: string;
	readonly runId?: string;
	readonly botName?: string;
	readonly cwd: string;
	readonly tools: readonly string[];
	readonly extensions: readonly string[];
	readonly skills: readonly string[];
	readonly mcpServers?: readonly string[];
	readonly sourcePath?: string;
	readonly model?: string;
	readonly promptSegments: readonly string[];
	readonly taskSummary?: string;
	readonly memoryAccess?: PiBotsDefinition["memoryAccess"];
	readonly parentSessionId?: string;
	readonly depth: number;
	readonly parentHasUser: boolean;
	readonly permission: "ask" | "full";
	readonly resumeSessionFile?: string;
	readonly tainted?: boolean;
	readonly trustTier?: TaintTrustTier;
	readonly taintSources?: readonly string[];
	readonly runDir?: string;
	readonly protectedDataDirs?: readonly string[];
	readonly isolationVerified?: boolean;
}

export interface SpawnBotChildDeps extends LiveChildSessionHostDependencies {
	readonly eventBus: EventBus;
	readonly bots?: BotHostRuntime;
	readonly extensionHarness?: HarnessHost;
	readonly getModelRuntime: () => Promise<ModelRuntime>;
	readonly getSubagentModel: (agentName: string) => Promise<string | undefined>;
	readonly gate?: PermissionGate;
	readonly askGate?: Pick<AskGate, "ask"> & { boundSessionId?: () => string };
	readonly traces?: SessionTraces;
	readonly parentMode?: (parentSessionId: string) => PermissionMode;
	readonly parentModel?: (parentSessionId: string) => ReturnType<ModelRuntime["getModel"]>;
	readonly projectTrust: ChildProjectTrust;
	readonly agentDir?: string;
	readonly onScheduleUpdated?: (event: ScheduleUpdatedEvent) => void;
}

/** Root directory for persisted subagent sessions (isolated from primary session list). */
function subagentSessionsRoot(agentDir: string = getAgentDir()): string {
	return join(agentDir, "sessions-subagents");
}

/** Returns true if `filePath` is inside the subagent sessions directory. */
export function isSubagentSessionPath(filePath: string, agentDir?: string): boolean {
	const root = resolve(subagentSessionsRoot(agentDir));
	const normalized = resolve(filePath);
	return normalized === root || normalized.startsWith(root + sep);
}

function projectSlug(cwd: string): string {
	const slug = cwd.replaceAll(/[^A-Za-z0-9._-]+/gu, "-").replaceAll(/^-+|-+$/gu, "");
	return slug || "default";
}

export async function resolveModel(
	runtime: ModelRuntime,
	spec: string | undefined,
	fallback: Model<any> | undefined,
): Promise<Model<any> | undefined> {
	if (!spec) return fallback;
	const slash = spec.indexOf("/");
	if (slash > 0) return runtime.getModel(spec.slice(0, slash), spec.slice(slash + 1)) ?? fallback;
	const matches = (await runtime.getAvailable()).filter((model) => model.id === spec);
	return matches.length === 1 ? matches[0] : fallback;
}

function createDegradedChildUi(
	botLabel: string,
	gate: PermissionGate | undefined,
	askGate: Pick<AskGate, "ask"> | undefined,
): ExtensionUIContext | undefined {
	if (!gate || !askGate) return undefined;
	const base = makeUiContext(
		gate,
		askGate as AskGate,
		() => undefined,
		() => undefined,
	);
	return {
		...base,
		confirm: (title: string, message: string, options?: unknown) =>
			base.confirm(`[${botLabel}] ${title}`, message, options as never),
		select: (title: string, choices: string[], options?: unknown) =>
			base.select(`[${botLabel}] ${title}`, choices, options as never),
		input: (title: string, placeholder?: string, options?: unknown) =>
			base.input(`[${botLabel}] ${title}`, placeholder, options as never),
		custom: async () => undefined,
		setWidget: () => undefined,
		setTitle: () => undefined,
		setWorkingMessage: () => undefined,
	} as unknown as ExtensionUIContext;
}

/** Tracks the final assistant message outcome across multi-turn child tool loops. */
export function createChildMessageTracker() {
	let lastText = "";
	let lastStopReason: string | undefined;
	let lastErrorMessage: string | undefined;
	return {
		resetTurn() {
			lastStopReason = undefined;
			lastErrorMessage = undefined;
		},
		onEvent(event: unknown) {
			const rec = event as {
				type?: string;
				message?: { role?: string; content?: unknown; stopReason?: unknown; errorMessage?: unknown };
			};
			if (rec.type !== "message_end" || rec.message?.role !== "assistant") return;
			lastStopReason = typeof rec.message.stopReason === "string" ? rec.message.stopReason : undefined;
			const errMsg = typeof rec.message.errorMessage === "string" ? rec.message.errorMessage.trim() : "";
			lastErrorMessage = errMsg || undefined;
			if (Array.isArray(rec.message.content)) {
				const text = rec.message.content
					.filter(
						(part): part is { type: "text"; text: string } =>
							Boolean(part) &&
							typeof part === "object" &&
							(part as { type?: string }).type === "text" &&
							typeof (part as { text?: unknown }).text === "string",
					)
					.map((part) => part.text)
					.join("\n");
				if (text) lastText = text;
			}
		},
		getLastAssistantText: () => lastText || undefined,
		getLastStopReason: () => lastStopReason,
		getLastErrorMessage: () => lastErrorMessage,
	};
}

/**
 * Assemble a host-controlled child `AgentSession` for `@gyoungwe/pi-bots` (`pi-bots:session.spawn/v1`).
 * Shares parent `eventBus` (T762), isolates extensions via `childExtensionOptions`, and defers `bindExtensions`
 * until the first `prompt()` so `rekeyChildContext` runs before `session_start`.
 */
export async function spawnBotChildSession(
	deps: SpawnBotChildDeps,
	req: SpawnBotChildRequest,
): Promise<BotChildSessionHandle> {
	const agentDir = deps.agentDir ?? getAgentDir();
	const canonicalCwd = deps.projectTrust.cwd;
	const projectTrusted = deps.projectTrust.trusted;
	const runtime = await deps.getModelRuntime();
	const overrideModel = await deps.getSubagentModel(req.botName ?? req.botId);
	const requestedModel = overrideModel?.trim() || req.model?.trim() || undefined;
	const fallbackModel = req.parentSessionId ? deps.parentModel?.(req.parentSessionId) : undefined;
	const model = await resolveModel(runtime, requestedModel, fallbackModel);
	const sessionsRoot = subagentSessionsRoot(agentDir);
	const childDir = join(sessionsRoot, projectSlug(canonicalCwd));
	const sessionManager = await openOrCreateChildSessionManager({
		canonicalCwd,
		sessionsRoot,
		childDir,
		resumeSessionFile: req.resumeSessionFile,
	});
	const eventBus = createChildEventBus(deps.eventBus, sessionManager.getSessionId());

	const settingsManager = createChildSettingsManager({
		agentDir,
		canonicalCwd,
		projectTrusted,
	});
	const effectiveCaps = await resolveChildEffectiveCapabilities(
		{ ...req, canonicalCwd },
		{ ...(deps.bots ? { bots: deps.bots } : {}), projectTrusted },
	);
	const bundled = projectTrusted ? (deps.extensionHarness?.bundled() ?? []) : [];
	const mcpServers = effectiveCaps.mcpServers;
	const sessionTools = resolveChildSessionTools({
		botId: req.botId,
		botName: req.botName,
		tools: req.tools,
		mcpServers,
	});
	const childExt = childExtensionOptions({
		cwd: canonicalCwd,
		agentDir,
		settings: settingsManager,
		botId: req.botId,
		tools: sessionTools,
		allow: effectiveCaps.extensions,
		bundled,
	});
	const getEffectiveMode = createChildPermissionModeResolver(req, deps.parentMode);
	const effectiveMode = getEffectiveMode();
	const botLabel = req.botName ?? req.botId;
	const taskSummary = summarizeChildTask(req.taskSummary);
	const gate = deps.gate;
	const confirm = gate
		? (title: string, message: string, meta?: PermissionRequestMeta) =>
				gate.confirm(`[${botLabel}] ${title}`, message, {
					...meta,
					kind: meta?.kind ?? "other",
					source: { botName: botLabel, ...(taskSummary ? { taskSummary } : {}) },
				})
		: undefined;
	const permission = makePermissionGateExtensions(
		agentDir,
		buildChildPermissionGateOptions(req, {
			bundled: deps.extensionHarness?.bundled(),
			projectRoot: canonicalCwd,
			confirm,
			getEffectiveMode,
		}),
	);
	const hasBash = childSessionHasBash(sessionTools, settingsManager.getDefaultTools?.());
	const inlineFactories = placeFinalPermissionCheckLast([
		permission.gate,
		childInlineCalendarExtension({
			agentDir,
			cwd: canonicalCwd,
			botId: req.botId,
			botName: req.botName,
			tools: req.tools,
			tainted: req.tainted,
			taintSources: req.taintSources,
			onMutated: deps.onScheduleUpdated,
		}),
		...childMcpExtensions(mcpServers, agentDir),
		...childToolDiscoveryExtensions({ botId: req.botId, mcpServers, tools: req.tools }),
		...(deps.extensionHarness ? [makeHarnessExtension(deps.extensionHarness.deps(), "bot")] : []),
		...createPluginSecurityExtensions(agentDir, canonicalCwd, { includeEnvHint: hasBash }),
		permission.finalCheck,
	]);

	const appendSegments = [...req.promptSegments];
	const isReadonlyReview =
		!req.tools.some((t) => t === "write" || t === "edit" || t === "bash") &&
		`${req.botId} ${req.botName ?? ""}`.toLowerCase().includes("review");
	if (isReadonlyReview) {
		appendSegments.push(
			"Read-only review scope: distinguish primary review target files from allowed corroborating evidence files; locate line numbers/key fields and read long files in bounded slices first; never treat corroborating files as approved delivery artifacts.",
		);
	}
	const loader = new DefaultResourceLoader({
		cwd: canonicalCwd,
		agentDir,
		settingsManager,
		eventBus,
		noExtensions: true,
		noSkills: effectiveCaps.skills.length === 0,
		noPromptTemplates: true,
		extensionFactories: inlineFactories,
		...childExt,
		...(effectiveCaps.skillsOverride ? { skillsOverride: effectiveCaps.skillsOverride } : {}),
		...(appendSegments.length ? { appendSystemPrompt: appendSegments } : {}),
	});
	await loader.reload();

	const pluginBashTool = hasBash
		? createPluginSkillBashTool(agentDir, canonicalCwd, {
				commandPrefix: settingsManager.getShellCommandPrefix?.(),
				shellPath: settingsManager.getShellPath?.(),
			})
		: undefined;
	const { session } = await createAgentSession({
		cwd: canonicalCwd,
		agentDir,
		model,
		modelRuntime: runtime,
		tools: sessionTools,
		...(pluginBashTool ? { customTools: [pluginBashTool] } : {}),
		resourceLoader: loader,
		settingsManager,
		sessionManager,
	});

	const uiContext = createDegradedChildUi(botLabel, deps.gate, deps.askGate);
	const diagnostics = deps.traces ? createSessionExtensionDiagnostics(session, deps.traces) : undefined;
	let bound = false;
	const ensureBound = async () => {
		if (bound) return;
		bound = true;
		await session.bindExtensions({
			...(diagnostics ? { onError: diagnostics.onError } : {}),
			...(uiContext ? { uiContext, mode: "rpc" as const } : {}),
		});
		activateAllowedDeferredTools(session, sessionTools);
	};

	const tracker = createChildMessageTracker();
	const unsub = session.subscribe((event) => tracker.onEvent(event));
	const controls = await createLiveChildSessionControls(deps, req, session, ensureBound, tracker.resetTurn);
	return {
		sessionId: session.sessionId,
		sessionFile: sessionManager.getSessionFile(),
		effectiveMode,
		prompt: controls.prompt,
		steer: controls.steer,
		followUp: controls.followUp,
		subscribe: (listener) => session.subscribe(listener as never),
		abort: controls.abort,
		dispose: async () => {
			controls.unregister();
			unsub();
			diagnostics?.dispose();
			try {
				await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			} finally {
				session.dispose();
			}
		},
		getLastAssistantText: tracker.getLastAssistantText,
		getLastStopReason: tracker.getLastStopReason,
		getLastErrorMessage: tracker.getLastErrorMessage,
		getTokenUsage: () => session.getSessionStats().tokens.total,
		getUsageRecord: () => buildChildUsageRecord(session.getSessionStats(), session.model),
	};
}
