import { mkdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { PermissionMode } from "@drone/shared";
import type { Model } from "@earendil-works/pi-ai";
import { makePermissionGateExtensions, placeFinalPermissionCheckLast } from "@gyoungwe/drone-harness";
import type { BotHostRuntime } from "../../bots/host-runtime";
import { makeHarnessExtension } from "../../extensions/harness";
import type { HarnessHost } from "../../extensions/harness-host";
import type { PermissionGate, PermissionRequestMeta } from "../../permissions/gate";
import { protectInternalProviderBridgeTools } from "../../services/session-codemode-and-tools";
import type { AskGate } from "../../session/ask-gate";
import { createSessionExtensionDiagnostics } from "../../session/extension-errors";
import type { SessionTraces } from "../../session/traces";
import { makeUiContext } from "../../session/ui-context";
import {
	loadDurableMemoryBlock,
	type MemoryAccessLike,
	readableLayersFromAccess,
} from "../../session-engine/harness/durable-memory-block";
import {
	createAgentSession,
	createAntigravityAcpExtensionFactory,
	DefaultResourceLoader,
	type EventBus,
	type ExtensionUIContext,
	getAgentDir,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
} from "../../session-engine/sdk";
import { activateAllowedDeferredTools, childExtensionOptions } from "./child-extensions";
import {
	childMcpExtensions,
	childToolDiscoveryExtensions,
	resolveChildMcpServers,
	resolveChildSessionTools,
} from "./child-mcp";

export interface SubagentUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	totalTokens: { tokens: number };
}

export interface BotChildUsageRecord {
	readonly provider: string;
	readonly model: string;
	readonly usage: {
		readonly input: number;
		readonly output: number;
		readonly cacheRead: number;
		readonly cacheWrite: number;
		readonly totalTokens: number;
		readonly cost: {
			readonly input: number;
			readonly output: number;
			readonly cacheRead: number;
			readonly cacheWrite: number;
			readonly total: number;
		};
	};
}

/** Host handle returned to `@gyoungwe/pi-bots` via `pi-bots:session.spawn/v1`. */
export interface BotChildSessionHandle {
	readonly sessionId: string;
	prompt(text: string): Promise<void>;
	subscribe(listener: (event: unknown) => void): () => void;
	abort(): Promise<void>;
	dispose(): void;
	getLastAssistantText(): string | undefined;
	getLastStopReason(): string | undefined;
	getLastErrorMessage(): string | undefined;
	getTokenUsage(): number;
	getUsageRecord?(): BotChildUsageRecord | undefined;
}

/** Build a Pi 1.8 `pi.appendUsage()`-compatible usage summary from child session stats. */
export function buildChildUsageRecord(
	stats: {
		tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
		cost: number;
	},
	model: { provider: string; id: string } | undefined,
): BotChildUsageRecord | undefined {
	if (!model || !Number.isFinite(stats.tokens.total) || stats.tokens.total <= 0) return undefined;
	return {
		provider: model.provider,
		model: model.id,
		usage: {
			input: stats.tokens.input,
			output: stats.tokens.output,
			cacheRead: stats.tokens.cacheRead,
			cacheWrite: stats.tokens.cacheWrite,
			totalTokens: stats.tokens.total,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: stats.cost },
		},
	};
}

export interface SpawnBotChildRequest {
	readonly botId: string;
	readonly botName?: string;
	readonly cwd: string;
	readonly tools: readonly string[];
	readonly extensions: readonly string[];
	readonly skills: readonly string[];
	readonly mcpServers?: readonly string[];
	readonly sourcePath?: string;
	readonly model?: string;
	readonly promptSegments: readonly string[];
	readonly memoryAccess?: MemoryAccessLike;
	readonly parentSessionId?: string;
	readonly depth: number;
	readonly parentHasUser: boolean;
	readonly permission: "ask" | "full";
}

export interface SpawnBotChildDeps {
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
	readonly projectTrusted: boolean;
	readonly agentDir?: string;
}

/** Root directory for persisted subagent sessions (isolated from primary session list). */
export function subagentSessionsRoot(agentDir: string = getAgentDir()): string {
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

/**
 * Security invariant: `permission: "full"` is ONLY honored when `depth === 1` AND the parent
 * session is an interactive user session (`parentHasUser === true`). Deeper or background runs
 * always downgrade to `"default"` (`ask`).
 */
export function resolveChildPermissionMode(
	req: Pick<SpawnBotChildRequest, "permission" | "depth" | "parentHasUser">,
): PermissionMode {
	return req.permission === "full" && req.depth === 1 && req.parentHasUser ? "fullAccess" : "default";
}

/**
 * Inherited `fullAccess` in a child bot (irreversible ops and Antigravity ACP permission auto-allow)
 * requires BOTH the child's own permission invariant (`resolveChildPermissionMode`) AND an interactive `fullAccess` parent.
 */
export function resolveChildAntigravityPermissionMode(
	req: Pick<SpawnBotChildRequest, "permission" | "depth" | "parentHasUser" | "parentSessionId">,
	parentMode?: (parentSessionId: string) => PermissionMode,
): PermissionMode {
	if (resolveChildPermissionMode(req) !== "fullAccess") return "default";
	return req.parentSessionId && parentMode?.(req.parentSessionId) === "fullAccess" ? "fullAccess" : "default";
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
 *
 * Key invariants:
 * - Shares the parent session's `eventBus` (fixes T762).
 * - Loads `noExtensions: true` + bundled `*.readonly.*` + whitelisted third-party `*.readonly.*`.
 * - Defers `session.bindExtensions(...)` until the first `prompt()` call so `pi-bots/child-runner`
 *   has already run `rekeyChildContext(placeholderId, session.sessionId, runCtx)` before `session_start`
 *   fires and `pi-bots` readonly entry registers `contact_supervisor` / `handoff_report` / `subagent`.
 */
export async function spawnBotChildSession(
	deps: SpawnBotChildDeps,
	req: SpawnBotChildRequest,
): Promise<BotChildSessionHandle> {
	const agentDir = deps.agentDir ?? getAgentDir();
	const runtime = await deps.getModelRuntime();
	const overrideModel = await deps.getSubagentModel(req.botName ?? req.botId);
	const requestedModel = overrideModel?.trim() || req.model?.trim() || undefined;
	const fallbackModel = req.parentSessionId ? deps.parentModel?.(req.parentSessionId) : undefined;
	const model = await resolveModel(runtime, requestedModel, fallbackModel);
	const childDir = join(subagentSessionsRoot(agentDir), projectSlug(req.cwd));
	await mkdir(childDir, { recursive: true });

	const settingsManager = SettingsManager.inMemory();
	const bundled = deps.projectTrusted ? (deps.extensionHarness?.bundled() ?? []) : [];
	const childExt = childExtensionOptions({
		cwd: req.cwd,
		agentDir,
		settings: settingsManager,
		botId: req.botId,
		tools: req.tools,
		allow: req.extensions,
		bundled,
	});
	const mcpServers = await resolveChildMcpServers(req, deps);
	const effectiveMode = resolveChildPermissionMode(req);
	const botLabel = req.botName ?? req.botId;
	const gate = deps.gate;
	const confirm = gate
		? (title: string, message: string, meta?: PermissionRequestMeta) =>
				gate.confirm(`[${botLabel}] ${title}`, message, meta)
		: undefined;
	const childPermissionMode = () => resolveChildAntigravityPermissionMode(req, deps.parentMode);
	const permission = makePermissionGateExtensions(agentDir, {
		projectRoot: req.cwd,
		confirm,
		getMode: () => effectiveMode,
		irreversibleMode: childPermissionMode,
	});
	const inlineFactories = placeFinalPermissionCheckLast([
		createAntigravityAcpExtensionFactory({ getPermissionMode: childPermissionMode }),
		permission.gate,
		...childMcpExtensions(mcpServers, agentDir),
		...childToolDiscoveryExtensions({ botId: req.botId, mcpServers, tools: req.tools }),
		...(deps.extensionHarness ? [makeHarnessExtension(deps.extensionHarness.deps(), "bot")] : []),
		permission.finalCheck,
	]);

	let appendSegments = [...req.promptSegments];
	if (deps.extensionHarness?.piCore) {
		let access = req.memoryAccess;
		if (!access && deps.bots) {
			try {
				const roster = await deps.bots.readRoster({ cwd: req.cwd, projectTrusted: deps.projectTrusted });
				access = roster.find((entry) => entry.id === req.botId)?.memoryAccess;
			} catch {
				// 名册不可读时使用默认权限
			}
		}
		const durable = await loadDurableMemoryBlock({
			piCore: deps.extensionHarness.piCore,
			cwd: deps.projectTrusted ? req.cwd : null,
			allowedLayers: readableLayersFromAccess(access),
			botId: req.botId,
		});
		if (durable.text) appendSegments = [...appendSegments, durable.text];
	}

	const loader = new DefaultResourceLoader({
		cwd: req.cwd,
		agentDir,
		settingsManager,
		eventBus: deps.eventBus,
		noExtensions: true,
		noSkills: req.skills.length === 0,
		noPromptTemplates: true,
		extensionFactories: inlineFactories,
		...childExt,
		...(appendSegments.length ? { appendSystemPrompt: appendSegments } : {}),
	});
	await loader.reload();

	const sessionTools = resolveChildSessionTools({ botId: req.botId, tools: req.tools, mcpServers });
	const sessionManager = SessionManager.create(req.cwd, childDir);
	const { session } = await createAgentSession({
		cwd: req.cwd,
		agentDir,
		model,
		modelRuntime: runtime,
		tools: sessionTools,
		resourceLoader: loader,
		settingsManager,
		sessionManager,
	});
	protectInternalProviderBridgeTools(session);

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

	return {
		sessionId: session.sessionId,
		prompt: async (text: string) => {
			await ensureBound();
			tracker.resetTurn();
			await session.prompt(text);
		},
		subscribe: (listener) => session.subscribe(listener as never),
		abort: () => session.abort(),
		dispose: () => {
			unsub();
			diagnostics?.dispose();
			session.dispose();
		},
		getLastAssistantText: tracker.getLastAssistantText,
		getLastStopReason: tracker.getLastStopReason,
		getLastErrorMessage: tracker.getLastErrorMessage,
		getTokenUsage: () => session.getSessionStats().tokens.total,
		getUsageRecord: () => buildChildUsageRecord(session.getSessionStats(), session.model),
	};
}
