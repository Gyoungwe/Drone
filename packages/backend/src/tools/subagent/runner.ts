import { mkdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { PermissionMode } from "@drone/shared";
import type { Model } from "@earendil-works/pi-ai";
import { makeHarnessExtension } from "../../extensions/harness";
import type { HarnessHost } from "../../extensions/harness-host";
import { makePermissionGateExtensions, placeFinalPermissionCheckLast } from "../../permissions/extension";
import type { PermissionGate, PermissionRequestMeta } from "../../permissions/gate";
import type { AskGate } from "../../session/ask-gate";
import { createSessionExtensionDiagnostics } from "../../session/extension-errors";
import type { SessionTraces } from "../../session/traces";
import { makeUiContext } from "../../session/ui-context";
import {
	createAgentSession,
	DefaultResourceLoader,
	type EventBus,
	type ExtensionUIContext,
	getAgentDir,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
} from "../../session-engine/sdk";
import { activateAllowedDeferredTools, childExtensionOptions } from "./child-extensions";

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
	prompt(text: string): Promise<void>;
	subscribe(listener: (event: unknown) => void): () => void;
	abort(): Promise<void>;
	dispose(): void;
	getLastAssistantText(): string | undefined;
	getTokenUsage(): number;
}

export interface SpawnBotChildRequest {
	readonly botId: string;
	readonly botName?: string;
	readonly cwd: string;
	readonly tools: readonly string[];
	readonly extensions: readonly string[];
	readonly skills: readonly string[];
	readonly model?: string;
	readonly promptSegments: readonly string[];
	readonly parentSessionId?: string;
	readonly depth: number;
	readonly parentHasUser: boolean;
	readonly permission: "ask" | "full";
}

export interface SpawnBotChildDeps {
	readonly eventBus: EventBus;
	readonly extensionHarness?: HarnessHost;
	readonly getModelRuntime: () => Promise<ModelRuntime>;
	readonly getSubagentModel: (agentName: string) => Promise<string | undefined>;
	readonly gate?: PermissionGate;
	readonly askGate?: Pick<AskGate, "ask"> & { boundSessionId?: () => string };
	readonly traces?: SessionTraces;
	readonly parentMode?: (parentSessionId: string) => PermissionMode;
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
	const slug = cwd.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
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
	const model = await resolveModel(runtime, overrideModel ?? req.model, undefined);
	const childDir = join(subagentSessionsRoot(agentDir), projectSlug(req.cwd));
	await mkdir(childDir, { recursive: true });

	const settingsManager = SettingsManager.inMemory();
	const bundled = deps.projectTrusted ? (deps.extensionHarness?.bundled() ?? []) : [];
	const childExt = childExtensionOptions({
		cwd: req.cwd,
		agentDir,
		settings: settingsManager,
		allow: req.extensions,
		bundled,
	});
	const effectiveMode = resolveChildPermissionMode(req);
	const botLabel = req.botName ?? req.botId;
	const gate = deps.gate;
	const confirm = gate
		? (title: string, message: string, meta?: PermissionRequestMeta) =>
				gate.confirm(`[${botLabel}] ${title}`, message, meta)
		: undefined;
	const permission = makePermissionGateExtensions(agentDir, {
		projectRoot: req.cwd,
		confirm,
		getMode: () => effectiveMode,
		irreversibleMode: () =>
			effectiveMode === "fullAccess" &&
			req.parentSessionId !== undefined &&
			req.parentSessionId.length > 0 &&
			deps.parentMode?.(req.parentSessionId) === "fullAccess"
				? "fullAccess"
				: "default",
	});
	const inlineFactories = placeFinalPermissionCheckLast([
		permission.gate,
		...(deps.extensionHarness ? [makeHarnessExtension(deps.extensionHarness.deps(), "bot")] : []),
		permission.finalCheck,
	]);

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
		...(req.promptSegments.length ? { appendSystemPrompt: [...req.promptSegments] } : {}),
	});
	await loader.reload();

	const sessionManager = SessionManager.create(req.cwd, childDir);
	const { session } = await createAgentSession({
		cwd: req.cwd,
		agentDir,
		model,
		modelRuntime: runtime,
		tools: req.tools.length ? [...req.tools] : ["read", "grep", "find", "ls"],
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
		activateAllowedDeferredTools(session, req.tools);
	};

	let lastText = "";
	const unsub = session.subscribe((event) => {
		const rec = event as { type?: string; message?: { role?: string; content?: unknown } };
		if (
			rec.type === "message_end" &&
			rec.message?.role === "assistant" &&
			Array.isArray(rec.message.content)
		) {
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
	});

	return {
		sessionId: session.sessionId,
		prompt: async (text: string) => {
			await ensureBound();
			await session.prompt(text);
		},
		subscribe: (listener) => session.subscribe(listener as never),
		abort: () => session.abort(),
		dispose: () => {
			unsub();
			diagnostics?.dispose();
			session.dispose();
		},
		getLastAssistantText: () => lastText || undefined,
		getTokenUsage: () => session.getSessionStats().tokens.total,
	};
}
