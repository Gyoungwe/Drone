import { isAbsolute } from "node:path";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import {
	bashAskTitle,
	evaluateBashCommand,
	evaluateBashSegment,
	evaluateRules,
	irreversibleCommand,
	irreversibleMessage,
	type McpToolPolicyMeta,
	matchTextFor,
	memoryVerdict,
	type PermissionAction,
	type PermissionAuditEntry,
	type PermissionConfig,
	type PermissionConfirm,
	type PermissionMode,
	type PermissionRequestMeta,
} from "@gyoungwe/drone-contracts/permissions";
import type { PermissionAuditLog } from "./audit.ts";
import { guardBotToolCall } from "./bot-guard.ts";
import {
	buildPromptRequestMeta,
	formatDeniedReason,
	permissionKindForTool,
	resolveMcpCallInfo,
	runPermissionConfirm,
} from "./confirm.ts";
import { guardHarnessConfigToolCall } from "./harness-config-guard.ts";
import {
	evaluateEffectiveDesktopFocusGuard,
	evaluateMcpPermissionPolicy,
	resolveEffectiveMcpToolMeta,
} from "./mcp-guard.ts";
import { allowProjectOrTaskWrite, evaluatePathBoundary, PATH_TOOLS } from "./path-boundary.ts";
import { suggestPattern } from "./paths.ts";
import { applyRunDirGuard, type RunDirGuardContext } from "./run-dir-guard.ts";
import { buildEffectiveTaintContext, guardTaintedToolCall, type TaintTrustTier } from "./taint-guard.ts";
import { canonicalTarget } from "./task-consent.ts";
import { isRmSegment, rmSegmentExempt } from "./tmp-zone.ts";
import type { WorkspacesConfig } from "./workspaces.ts";

export interface PermissionEvalDeps {
	readonly agentDir: string;
	readonly projectRoot: () => string | null;
	readonly loadConfig: () => PermissionConfig;
	readonly loadWorkspaces: () => WorkspacesConfig;
	readonly audit: PermissionAuditLog;
	readonly sessionAllowed: Set<string>;
	readonly getMode: () => PermissionMode;
	readonly manualProjectEdits: () => boolean;
	readonly irreversibleMode: () => PermissionMode;
	readonly confirm?: PermissionConfirm;
	readonly tainted?: () => boolean;
	readonly trustTier?: () => TaintTrustTier | undefined;
	readonly taintSources?: () => readonly string[];
	readonly interactive?: () => boolean;
	readonly isChildSession?: () => boolean;
	readonly runDirContext?: () => RunDirGuardContext | undefined;
	readonly getMcpToolMeta?: (toolName: string) => McpToolPolicyMeta | undefined;
}

interface PromptPermissionOpts {
	projectRoot: string | null;
	input: Record<string, unknown>;
	isPath: boolean;
	matchText: string | null;
	patternText: string | null;
	bashResult: { command: string; segment: string } | null;
	irreversible: ReturnType<typeof irreversibleCommand>;
	pending: string[] | null;
	sessionOnly?: boolean;
	reasonNote?: string;
	mcpMeta?: McpToolPolicyMeta;
}

async function promptForPermission(
	event: ToolCallEvent,
	ctx: ExtensionContext,
	deps: PermissionEvalDeps,
	opts: PromptPermissionOpts,
): Promise<{ block: boolean; reason: string } | undefined> {
	const { projectRoot, input, isPath, matchText, patternText, bashResult, irreversible, pending } = opts;
	const bashAsk = bashResult && bashAskTitle(bashResult.command, pending, bashResult.segment);
	const title = irreversible
		? `bash: ${matchText}`
		: bashAsk
			? bashAsk.title
			: isPath && patternText
				? suggestPattern(event.toolName, { path: patternText })
				: suggestPattern(event.toolName, input);
	const target =
		isPath && patternText && isAbsolute(patternText)
			? await canonicalTarget(patternText).catch(() => patternText)
			: matchText;
	const detail = [
		irreversible && irreversibleMessage(irreversible.kind),
		opts.reasonNote,
		target ?? JSON.stringify(input).slice(0, 500),
	]
		.filter(Boolean)
		.join("\n\n");
	const meta = buildPromptRequestMeta({
		kind: permissionKindForTool(event.toolName, isPath, Boolean(bashResult)),
		sessionOnly: Boolean(irreversible || bashAsk?.sessionOnly || opts.sessionOnly),
		irreversible: Boolean(irreversible),
		mcpInfo: resolveMcpCallInfo(event.toolName, input, opts.mcpMeta),
	});
	const outcome = await runPermissionConfirm(deps.confirm, ctx, title, detail, meta, {
		agentDir: deps.agentDir,
		projectRoot,
		sessionAllowed: deps.sessionAllowed,
	});
	return outcome.allowed
		? undefined
		: { block: true, reason: formatDeniedReason(event.toolName, title, outcome.feedback) };
}

function recordAuditEntry(
	deps: PermissionEvalDeps,
	ctx: ExtensionContext,
	tool: string,
	action: "deny" | "ask",
	text: string,
	boundary?: PermissionAuditEntry["boundary"],
): void {
	deps.audit.record({
		t: new Date().toISOString(),
		sessionId: ctx.sessionManager?.getSessionId(),
		tool,
		action,
		text: text.slice(0, 500),
		cwd: ctx.cwd,
		...(boundary ? { boundary } : {}),
	});
}

function resolveBaseRuleAction(
	event: ToolCallEvent,
	matchText: string | null,
	config: ReturnType<PermissionEvalDeps["loadConfig"]>,
	rmExempt: (segment: string) => PermissionAction | null,
	deps: PermissionEvalDeps,
	cwd: string | undefined,
	projectRoot: string | null,
) {
	const bashResult =
		event.toolName === "bash" && matchText
			? { ...evaluateBashCommand(config.rules, matchText, "ask", rmExempt), command: matchText }
			: null;
	let action: PermissionAction = bashResult
		? bashResult.action
		: evaluateRules(config.rules, event.toolName, matchText);
	const irreversible =
		bashResult && matchText && action !== "deny" && deps.irreversibleMode() !== "fullAccess"
			? irreversibleCommand(matchText)
			: undefined;
	if (irreversible) action = "ask";
	const mcpMeta = resolveEffectiveMcpToolMeta(
		event.toolName,
		deps.agentDir,
		cwd,
		deps.getMcpToolMeta?.(event.toolName),
		projectRoot,
	);
	const mcpPolicy =
		action !== "deny"
			? evaluateMcpPermissionPolicy(
					event.toolName,
					deps.agentDir,
					cwd,
					mcpMeta,
					projectRoot,
					(event.input ?? {}) as Record<string, unknown>,
				)
			: undefined;
	if (mcpPolicy?.action === "ask") action = "ask";
	return {
		bashResult,
		action,
		irreversible,
		sessionOnly: mcpPolicy?.sessionOnly === true,
		reasonNote: mcpPolicy?.action === "ask" ? mcpPolicy.reason : undefined,
		mcpMeta,
	};
}

async function resolveAskPermission(
	event: ToolCallEvent,
	ctx: ExtensionContext,
	config: ReturnType<PermissionEvalDeps["loadConfig"]>,
	deps: PermissionEvalDeps,
	opts: {
		action: PermissionAction;
		projectRoot: string | null;
		patternText: string | null;
		fullAccess: boolean;
		isPath: boolean;
		matchText: string | null;
		input: Record<string, unknown>;
		bashResult: { command: string; segment: string } | null;
		irreversible: ReturnType<typeof irreversibleCommand>;
		rmExempt: (seg: string) => PermissionAction | null;
		boundary?: PermissionAuditEntry["boundary"];
		sessionOnly?: boolean;
		reasonNote?: string;
		mcpMeta?: McpToolPolicyMeta;
	},
): Promise<{ block: boolean; reason: string } | undefined> {
	const remembered =
		(opts.projectRoot &&
			!opts.irreversible &&
			!opts.sessionOnly &&
			deps.loadWorkspaces().projects[opts.projectRoot]?.allowed) ||
		[];
	const mcpInfo = resolveMcpCallInfo(event.toolName, opts.input, opts.mcpMeta);
	if (
		mcpInfo?.readOnly &&
		!opts.sessionOnly &&
		!opts.irreversible &&
		remembered.includes(`mcp_readonly:${mcpInfo.canonicalServer}`)
	)
		return;
	const ruleAllows = (s: string) => evaluateBashSegment(config.rules, s, "ask", opts.rmExempt) === "allow";
	const verdict = memoryVerdict(event.toolName, opts.patternText, remembered, ruleAllows);
	if (verdict.remembered) return;
	if (opts.fullAccess) {
		recordAuditEntry(
			deps,
			ctx,
			event.toolName,
			"ask",
			opts.bashResult?.segment ??
				(opts.isPath ? opts.patternText : opts.matchText) ??
				JSON.stringify(opts.input),
			opts.boundary,
		);
		return;
	}
	return promptForPermission(event, ctx, deps, { ...opts, pending: verdict.pending });
}

async function applyTaintGuard(
	event: ToolCallEvent,
	ctx: ExtensionContext,
	deps: PermissionEvalDeps,
	projectRoot: string | null,
): Promise<{ block: boolean; reason: string } | undefined> {
	const taintContext = buildEffectiveTaintContext(deps, ctx, projectRoot);
	if (!taintContext) return undefined;
	const mcpToolMeta = resolveEffectiveMcpToolMeta(
		event.toolName,
		deps.agentDir,
		ctx.cwd,
		deps.getMcpToolMeta?.(event.toolName),
		projectRoot,
	);
	const decision = guardTaintedToolCall(event, taintContext, mcpToolMeta);
	if (!decision) return undefined;
	const input = (event.input ?? {}) as Record<string, unknown>;
	const matchText = matchTextFor(event.toolName, input);
	recordAuditEntry(
		deps,
		ctx,
		event.toolName,
		decision.action,
		`[taint:${decision.category}] ${matchText ?? JSON.stringify(input)}`,
	);
	if (decision.action === "deny") return { block: true, reason: decision.reason };
	const title = `[Tainted] ${suggestPattern(event.toolName, input)}`;
	const isTaintedPath =
		PATH_TOOLS.has(event.toolName.trim().toLowerCase()) ||
		decision.category === "outside-write" ||
		decision.category === "sensitive-write";
	const meta: PermissionRequestMeta = {
		kind: permissionKindForTool(event.toolName, isTaintedPath, decision.category === "exec"),
		explicit: true,
		sessionOnly: true,
		...(isTaintedPath ? { protectedWrite: true, scenario: "protected_write" as const } : {}),
	};
	const outcome = await runPermissionConfirm(deps.confirm, ctx, title, decision.reason, meta, {
		agentDir: deps.agentDir,
		projectRoot,
		sessionAllowed: deps.sessionAllowed,
	});
	return outcome.allowed
		? undefined
		: {
				block: true,
				reason: outcome.feedback ? `${decision.reason} User feedback: ${outcome.feedback}` : decision.reason,
			};
}

async function runPreRuleGuards(
	event: ToolCallEvent,
	ctx: ExtensionContext,
	deps: PermissionEvalDeps,
	projectRoot: string | null,
): Promise<{ block: boolean; reason: string } | undefined> {
	const pre =
		(await guardHarnessConfigToolCall(event, ctx, deps, projectRoot)) ??
		(await guardBotToolCall(event, ctx, deps.agentDir, projectRoot)) ??
		(await applyTaintGuard(event, ctx, deps, projectRoot));
	if (pre) return pre;
	const input = (event.input ?? {}) as Record<string, unknown>;
	const focus = evaluateEffectiveDesktopFocusGuard(
		event.toolName,
		input,
		deps.agentDir,
		ctx.cwd,
		deps.getMcpToolMeta?.(event.toolName),
		projectRoot,
	);
	if (focus) {
		recordAuditEntry(
			deps,
			ctx,
			event.toolName,
			"deny",
			`[pm192:${focus.kind}] field=${focus.matchedField ?? focus.tool}`,
		);
		return { block: true, reason: focus.reason };
	}
	return applyRunDirGuard(event, ctx, deps, projectRoot);
}

export async function evaluatePermissionCall(
	event: ToolCallEvent,
	ctx: ExtensionContext,
	deps: PermissionEvalDeps,
): Promise<{ block: boolean; reason: string } | undefined> {
	const projectRoot = deps.projectRoot();
	const preBlocked = await runPreRuleGuards(event, ctx, deps, projectRoot);
	if (preBlocked) return preBlocked;
	const config = deps.loadConfig();
	if (!config.enabled) return;

	const mode = deps.getMode();
	const fullAccess = mode === "fullAccess";
	const input = (event.input ?? {}) as Record<string, unknown>;
	const matchText = matchTextFor(event.toolName, input);
	const base: string | undefined = projectRoot ?? ctx.cwd;
	const rmExempt = (seg: string): PermissionAction | null =>
		isRmSegment(seg) && rmSegmentExempt(seg, base) ? config.outside.temporary : null;
	const resolved = resolveBaseRuleAction(event, matchText, config, rmExempt, deps, ctx.cwd, projectRoot);
	if (resolved.action === "deny") {
		if (!fullAccess)
			return {
				block: true,
				reason: `Blocked by permission rule (${event.toolName}). The user can change this in permissions.json.`,
			};
		recordAuditEntry(
			deps,
			ctx,
			event.toolName,
			"deny",
			resolved.bashResult?.segment ?? matchText ?? JSON.stringify(input),
		);
		return;
	}
	const isPath = PATH_TOOLS.has(event.toolName);
	const bound = evaluatePathBoundary(
		event.toolName,
		matchText,
		base,
		projectRoot,
		resolved.action,
		config,
		deps.loadWorkspaces,
	);
	if (
		bound.action === "ask" &&
		(await allowProjectOrTaskWrite(event, ctx, config, deps, {
			projectRoot,
			patternText: bound.patternText,
			outside: bound.outside,
			mode,
		}))
	) {
		return;
	}
	if (bound.action === "allow") return;
	return resolveAskPermission(event, ctx, config, deps, {
		...bound,
		...resolved,
		projectRoot,
		fullAccess,
		isPath,
		matchText,
		input,
		rmExempt,
	});
}
