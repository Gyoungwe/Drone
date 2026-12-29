import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONTROL_CHAR_RE, redactSecrets } from "@gyoungwe/drone-contracts";
import {
	canonicalMcpServerName,
	isExplicitlyReadOnlyMcpTool,
	type McpToolPolicyMeta,
	type PermissionConfirm,
	type PermissionRequestKind,
	type PermissionRequestMeta,
	parseMcpToolName,
} from "@gyoungwe/drone-contracts/permissions";
import { rememberProjectPattern } from "./workspaces.ts";

const CONTROL_STRIP_RE = new RegExp(CONTROL_CHAR_RE.source, "gu");
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI/OSC escape stripping
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/gu;

function sanitizeUiFeedback(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const cleaned = raw
		.slice(0, 4096)
		.replaceAll(ANSI_ESCAPE_RE, "")
		.replaceAll(/[\r\n\t]+/gu, " ")
		.replaceAll(CONTROL_STRIP_RE, "")
		.trim();
	return redactSecrets(cleaned, undefined, "[redacted]", { highEntropy: false }).slice(0, 500).trim();
}

export const PERMISSION_OPTION_ONCE = "Allow once";
export const PERMISSION_OPTION_SESSION = "Allow for this session";
export const PERMISSION_OPTION_PROJECT = "Allow for this project";
export const PERMISSION_OPTION_DENY = "Deny";
export const PERMISSION_OPTION_DENY_FEEDBACK = "Deny with feedback";

export interface UiConfirmContext {
	readonly agentDir: string;
	readonly projectRoot: string | null;
	readonly sessionAllowed: Set<string>;
}

function isNoRememberRequest(meta: PermissionRequestMeta): boolean {
	return (
		meta.explicit === true ||
		meta.irreversible === true ||
		meta.protectedWrite === true ||
		meta.scenario === "bash_irreversible" ||
		meta.scenario === "protected_write" ||
		meta.scenario === "bot_definition" ||
		meta.scenario === "ui_customization"
	);
}

/**
 * Confirm a tool call via Pi's `ctx.ui.select(..., { blockedKind: "permission" })` (or `ctx.ui.confirm`
 * when `select` is unavailable on a minimal UI context).
 *
 * Security invariant: `!ctx.hasUI` (`hasUI === false`), missing `ctx.ui`, user cancel (`undefined`),
 * or any thrown error MUST fail closed (`false`).
 */
export async function confirmViaUi(
	ctx: ExtensionContext,
	title: string,
	detail: string,
	meta: PermissionRequestMeta,
	state: UiConfirmContext,
): Promise<boolean> {
	const noRemember = isNoRememberRequest(meta);
	if (!noRemember && state.sessionAllowed.has(title)) return true;
	if (ctx.hasUI === false || !ctx.ui) return false;
	try {
		if (typeof ctx.ui.select === "function") {
			const canRememberSession = !noRemember;
			const canRememberProject = !noRemember && !meta.sessionOnly && Boolean(state.projectRoot);
			const canGiveFeedback = meta.allowDenyFeedback !== false && typeof ctx.ui.input === "function";
			const options = [
				PERMISSION_OPTION_ONCE,
				...(canRememberSession ? [PERMISSION_OPTION_SESSION] : []),
				...(canRememberProject ? [PERMISSION_OPTION_PROJECT] : []),
				PERMISSION_OPTION_DENY,
				...(canGiveFeedback ? [PERMISSION_OPTION_DENY_FEEDBACK] : []),
			];
			const prompt = detail ? `${title}\n\n${detail}` : title;
			const choice = await ctx.ui.select(prompt, options, { blockedKind: "permission" });
			if (choice === PERMISSION_OPTION_ONCE) return true;
			if (choice === PERMISSION_OPTION_SESSION && canRememberSession) {
				state.sessionAllowed.add(title);
				return true;
			}
			if (choice === PERMISSION_OPTION_PROJECT && canRememberProject && state.projectRoot) {
				state.sessionAllowed.add(title);
				rememberProjectPattern(state.agentDir, state.projectRoot, title);
				return true;
			}
			if (choice === PERMISSION_OPTION_DENY_FEEDBACK && canGiveFeedback) {
				const raw = await ctx.ui.input("Deny with feedback", "Tell the assistant what to do instead", {
					blockedKind: "permission",
				});
				const feedback = sanitizeUiFeedback(raw);
				meta.onContextualOutcome?.({
					allowed: false,
					effect: "deny",
					...(feedback ? { feedback } : {}),
				});
			}
			return false;
		}
		if (typeof ctx.ui.confirm === "function") {
			return Boolean(await ctx.ui.confirm(title, detail, { blockedKind: "permission" }));
		}
		return false;
	} catch {
		return false;
	}
}

export async function runPermissionConfirm(
	confirm: PermissionConfirm | undefined,
	ctx: ExtensionContext,
	title: string,
	detail: string,
	meta: PermissionRequestMeta,
	state: UiConfirmContext,
): Promise<{ readonly allowed: boolean; readonly feedback?: string }> {
	let feedback: string | undefined;
	const wrappedMeta: PermissionRequestMeta = {
		...meta,
		onContextualOutcome: (outcome) => {
			if (outcome.feedback) feedback = outcome.feedback;
			meta.onContextualOutcome?.(outcome);
		},
	};
	let allowed = false;
	try {
		allowed = confirm
			? await confirm(title, detail, wrappedMeta)
			: await confirmViaUi(ctx, title, detail, wrappedMeta, state);
	} catch {
		allowed = false;
	}
	return { allowed, ...(feedback ? { feedback } : {}) };
}

export function formatDeniedReason(toolName: string, title: string, feedback?: string): string {
	if (feedback) {
		return `User denied this ${toolName} call (${title}). User feedback: ${feedback}. Follow the user's guidance instead of retrying the same action.`;
	}
	return `User denied this ${toolName} call (${title}). Do not retry the same action; ask the user or find another approach.`;
}

export function resolveMcpCallInfo(
	toolName: string,
	input: Record<string, unknown>,
	mcpMeta?: McpToolPolicyMeta,
) {
	const parsed = parseMcpToolName(toolName);
	const server = mcpMeta?.serverName?.trim() || parsed?.server;
	if (!server) return undefined;
	const tool = mcpMeta?.toolNameSegment?.trim() || parsed?.tool || toolName;
	const readOnly = isExplicitlyReadOnlyMcpTool(tool, mcpMeta?.annotations, input);
	return { server, canonicalServer: canonicalMcpServerName(server), tool, readOnly };
}

const COMMAND_EXEC_TOOL_RE =
	/^(?:bash|sh|zsh|shell|exec|powershell|pwsh|python3?|run_command|direct_job|submit_job|compute_run|run_script|run_code|codemode|pi_codemode|terminal|pty)$|(?:^|[_:-])(?:bash|shell|exec|powershell|pwsh|python3?|command|direct_job|submit_job|run_code|codemode|terminal|pty|spawn)(?:$|[_:-])/iu;

function isCommandExecTool(toolName: string): boolean {
	const trimmed = toolName.trim();
	if (!trimmed) return false;
	const lower = trimmed.toLowerCase();
	if (lower.startsWith("mcp__")) {
		const lastDelim = lower.lastIndexOf("__");
		const segment = lastDelim >= 5 ? trimmed.slice(lastDelim + 2).trim() : trimmed.slice(5).trim();
		return segment.length > 0 && COMMAND_EXEC_TOOL_RE.test(segment);
	}
	return COMMAND_EXEC_TOOL_RE.test(trimmed);
}

export function permissionKindForTool(
	toolName: string,
	isPath: boolean,
	isCommand: boolean,
): PermissionRequestKind {
	if (isPath) return "path";
	return isCommand || isCommandExecTool(toolName) ? "command" : "other";
}

export function buildPromptRequestMeta(opts: {
	readonly kind: PermissionRequestKind;
	readonly sessionOnly: boolean;
	readonly irreversible: boolean;
	readonly mcpInfo?: ReturnType<typeof resolveMcpCallInfo>;
}): PermissionRequestMeta {
	const { kind, sessionOnly, irreversible, mcpInfo } = opts;
	return {
		kind,
		...(sessionOnly ? { sessionOnly: true } : {}),
		...(irreversible ? { irreversible: true, scenario: "bash_irreversible" as const } : {}),
		...(!irreversible && mcpInfo
			? {
					mcpServer: mcpInfo.server,
					mcpTool: mcpInfo.tool,
					mcpReadOnly: mcpInfo.readOnly,
					scenario: mcpInfo.readOnly && !sessionOnly ? ("mcp_read" as const) : ("mcp_write" as const),
				}
			: {}),
	};
}
