import { createLogger } from "../log";
import { applyManagedEnvHintSection } from "../plugins/managed-env-hint";
import { TRUSTED_PROVIDER_POLICIES } from "../plugins/provider-registry";
import {
	attachSessionLsCompatShim,
	disposeSessionLsCompatShim,
	getHostPluginSecurityContext,
	resolveSessionSkillEnvSync,
	type SessionSkillEnvResult,
	stripHijackEnv,
} from "../plugins/session-skill-env";
import { redactToolResultEvent } from "../plugins/tool-result-redactor";
import { createBashToolDefinition, type InlineExtension, type ToolDefinition } from "./sdk";

const log = createLogger("plugin-bash-runtime");
const STATIC_PROVIDER_ENV_KEYS = new Set(
	TRUSTED_PROVIDER_POLICIES.flatMap((p) => p.allowedEnvKeys).map((k) => k.toUpperCase()),
);
const LS_COMPAT_ENV_KEYS = [
	"ANTIGRAVITY_LS_ADDRESS",
	"ANTIGRAVITY_CSRF_TOKEN",
	"ANTIGRAVITY_CONVERSATION_ID",
] as const;

type BashToolOpts = NonNullable<Parameters<typeof createBashToolDefinition>[1]>;

export interface PluginBashOptions {
	readonly commandPrefix?: string;
	readonly shellPath?: string;
	readonly operations?: BashToolOpts["operations"];
	readonly spawnHook?: BashToolOpts["spawnHook"];
	readonly getSessionId?: () => string | undefined;
}

export interface PluginSecurityExtensionsOptions {
	readonly includeEnvHint?: boolean;
}

const DEFAULT_SDK_TOOL_NAMES = ["read", "bash", "edit", "write"];
const isToolModifier = (t: string): boolean => t.startsWith("+") || t.startsWith("-");
const isBashToolName = (name: string): boolean => name === "bash" || name.startsWith("bash:");

/**
 * Mirrors Pi SDK's `tools` modifier resolution (`sdk.js`):
 * - If `tools` contains `+name`/`-name` modifiers, starts from `defaultTools` and applies modifiers in order.
 * - Otherwise treats `tools` as an explicit allowlist matching `bash` or `bash:*`.
 */
export function childSessionHasBash(
	sessionTools: readonly string[],
	defaultTools?: readonly string[],
): boolean {
	if (sessionTools.some(isToolModifier)) {
		let active = (defaultTools ?? DEFAULT_SDK_TOOL_NAMES).some(isBashToolName);
		for (const entry of sessionTools) {
			if (entry.startsWith("+") && isBashToolName(entry.slice(1))) active = true;
			else if (entry.startsWith("-") && isBashToolName(entry.slice(1))) active = false;
		}
		return active;
	}
	return sessionTools.some(isBashToolName);
}

function buildPluginBashSpawnHook(
	agentDir: string,
	sessionCwd: string,
	upstreamHook: BashToolOpts["spawnHook"],
	resolveSessionId: (envSessionId: string | undefined) => string | undefined,
): NonNullable<BashToolOpts["spawnHook"]> {
	return (ctx) => {
		const baseCtx = upstreamHook ? upstreamHook(ctx) : ctx;
		const sanitized = stripHijackEnv(baseCtx.env);
		const securityCtx = getHostPluginSecurityContext(agentDir);
		const managedKeys = new Set<string>(LS_COMPAT_ENV_KEYS);
		let grantReadFailed = false;
		try {
			for (const g of securityCtx?.grantService.listGrants().grants ?? []) {
				if (g.consumerKind !== "plugin") continue;
				for (const key of g.envKeys ?? []) managedKeys.add(key.toUpperCase());
			}
		} catch {
			grantReadFailed = true;
		}
		let resolved: SessionSkillEnvResult | undefined;
		try {
			resolved = resolveSessionSkillEnvSync(
				agentDir,
				sessionCwd,
				undefined,
				resolveSessionId(baseCtx.env.PI_SESSION_ID),
			);
		} catch (err) {
			grantReadFailed = true;
			log.warn("failed to resolve plugin skill env; skipping secret injection", {
				cwd: sessionCwd,
				error: String(err),
			});
		}
		if (grantReadFailed) {
			for (const k of STATIC_PROVIDER_ENV_KEYS) managedKeys.add(k);
		}
		for (const k of Object.keys(resolved?.env ?? {})) managedKeys.add(k.toUpperCase());
		for (const existingKey of Object.keys(sanitized)) {
			if (managedKeys.has(existingKey.toUpperCase())) delete sanitized[existingKey];
		}
		return { ...baseCtx, env: resolved?.injectedCount ? { ...sanitized, ...resolved.env } : sanitized };
	};
}

/**
 * Builds a custom `bash` tool whose `spawnHook` composes any upstream `spawnHook`,
 * strips startup-hijack env vars, and injects active plugin skill secrets for `(agentDir, sessionCwd)`.
 * Fails closed (0 secrets injected) if grant resolution throws.
 */
export function createPluginSkillBashTool(
	agentDir: string,
	sessionCwd: string,
	bashOpts?: PluginBashOptions,
): ToolDefinition | undefined {
	if (!getHostPluginSecurityContext(agentDir)) return undefined;
	let fallbackSessionId: string | undefined;
	const baseTool = createBashToolDefinition(sessionCwd, {
		...(bashOpts?.commandPrefix ? { commandPrefix: bashOpts.commandPrefix } : {}),
		...(bashOpts?.shellPath ? { shellPath: bashOpts.shellPath } : {}),
		...(bashOpts?.operations ? { operations: bashOpts.operations } : {}),
		spawnHook: buildPluginBashSpawnHook(
			agentDir,
			sessionCwd,
			bashOpts?.spawnHook,
			(envSid) => bashOpts?.getSessionId?.() ?? envSid ?? fallbackSessionId,
		),
	}) as unknown as ToolDefinition;

	return {
		...baseTool,
		execute: async (toolCallId, params, signal, onUpdate, ctx) => {
			const sessionId = bashOpts?.getSessionId?.() ?? ctx?.sessionManager?.getSessionId?.();
			if (sessionId) {
				fallbackSessionId = sessionId;
				try {
					await attachSessionLsCompatShim(agentDir, sessionCwd, { sessionId });
				} catch (err) {
					log.warn("failed to lazily attach ls-compat-shim before bash turn", {
						cwd: sessionCwd,
						sessionId,
						error: String(err),
					});
				}
			}
			return baseTool.execute(toolCallId, params, signal, onUpdate, ctx);
		},
	};
}

/**
 * Builds the inline extensions enforcing plugin secret redaction on `tool_result`
 * and optional zero-secret `envKeys` prompt hints on `before_agent_start`.
 */
export function createPluginSecurityExtensions(
	agentDir: string,
	cwd: string,
	options?: PluginSecurityExtensionsOptions,
): InlineExtension[] {
	const securityCtx = getHostPluginSecurityContext(agentDir);
	if (!securityCtx) return [];
	const redactor = securityCtx.redactor;
	const extensions: InlineExtension[] = [
		{
			name: "plugin-tool-result-redactor",
			factory: (pi) => {
				pi.on("tool_result", (event) => {
					return redactToolResultEvent(event, redactor) as
						| { content?: typeof event.content; details?: unknown }
						| undefined;
				});
				pi.on("session_shutdown", async (_event, ctx) => {
					const sessionId = ctx?.sessionManager?.getSessionId?.();
					if (sessionId) await disposeSessionLsCompatShim(agentDir, sessionId);
				});
			},
		},
	];
	if (options?.includeEnvHint !== false) {
		extensions.push({
			name: "plugin-managed-env-hint",
			factory: (pi) => {
				pi.on("before_agent_start", (event, ctx) => {
					applyManagedEnvHintSection(event, agentDir, ctx.cwd || cwd);
				});
			},
		});
	}
	return extensions;
}
