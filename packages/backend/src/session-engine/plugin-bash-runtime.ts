import { applyManagedEnvHintSection } from "../plugins/managed-env-hint";
import {
	getHostPluginSecurityContext,
	resolveSessionSkillEnvSync,
	stripHijackEnv,
} from "../plugins/session-skill-env";
import { redactToolResultEvent } from "../plugins/tool-result-redactor";
import { createBashToolDefinition, type InlineExtension, type ToolDefinition } from "./sdk";

export interface PluginBashOptions {
	readonly commandPrefix?: string;
	readonly shellPath?: string;
	readonly operations?: Parameters<typeof createBashToolDefinition>[1] extends infer O
		? O extends { operations?: infer Ops }
			? Ops
			: never
		: never;
}

/**
 * Builds a custom `bash` tool whose `spawnHook` strips startup-hijack env vars and injects
 * active plugin skill secrets for `(agentDir, sessionCwd)`. Shared by main sessions and child bots.
 */
export function createPluginSkillBashTool(
	agentDir: string,
	sessionCwd: string,
	bashOpts?: PluginBashOptions,
): ToolDefinition | undefined {
	if (!getHostPluginSecurityContext(agentDir)) return undefined;
	return createBashToolDefinition(sessionCwd, {
		...(bashOpts?.commandPrefix ? { commandPrefix: bashOpts.commandPrefix } : {}),
		...(bashOpts?.shellPath ? { shellPath: bashOpts.shellPath } : {}),
		...(bashOpts?.operations ? { operations: bashOpts.operations } : {}),
		spawnHook: (ctx) => {
			const resolved = resolveSessionSkillEnvSync(agentDir, sessionCwd);
			if (resolved.injectedCount === 0) return ctx;
			return { ...ctx, env: { ...stripHijackEnv(ctx.env), ...resolved.env } };
		},
	}) as unknown as ToolDefinition;
}

/**
 * Builds the inline extensions enforcing plugin secret redaction on `tool_result`
 * and zero-secret `envKeys` prompt hints on `before_agent_start`. Shared by main sessions and child bots.
 */
export function createPluginSecurityExtensions(agentDir: string, cwd: string): InlineExtension[] {
	const securityCtx = getHostPluginSecurityContext(agentDir);
	if (!securityCtx) return [];
	const redactor = securityCtx.redactor;
	return [
		{
			name: "plugin-tool-result-redactor",
			factory: (pi) => {
				pi.on("tool_result", (event) => {
					return redactToolResultEvent(event, redactor) as
						| { content?: typeof event.content; details?: unknown }
						| undefined;
				});
			},
		},
		{
			name: "plugin-managed-env-hint",
			factory: (pi) => {
				pi.on("before_agent_start", (event, ctx) => {
					applyManagedEnvHintSection(event, agentDir, ctx.cwd || cwd);
				});
			},
		},
	];
}
