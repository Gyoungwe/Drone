import { realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type {
	PermissionAuditEntry,
	PermissionConfig,
	PermissionConfirm,
	PermissionMode,
	PermissionRequestMeta,
} from "@gyoungwe/drone-contracts/permissions";
import {
	bashAskTitle,
	evaluateBashCommand,
	evaluateBashSegment,
	evaluateRules,
	irreversibleCommand,
	irreversibleMessage,
	matchTextFor,
	memoryVerdict,
	type PermissionAction,
} from "@gyoungwe/drone-contracts/permissions";
import type { PermissionAuditLog } from "./audit.ts";
import { guardBotToolCall } from "./bot-guard.ts";
import { confirmViaUi } from "./confirm.ts";
import { guardHarnessConfigToolCall } from "./harness-config-guard.ts";
import { suggestPattern, toolTargetPath } from "./paths.ts";
import { applyRunDirGuard, type RunDirGuardContext } from "./run-dir-guard.ts";
import { guardTaintedToolCall, readCtxTaintContext, type TaintTrustTier } from "./taint-guard.ts";
import { canonicalTarget, taskWriteAllowed } from "./task-consent.ts";
import { isRmSegment, isTemporaryPath, rmSegmentExempt } from "./tmp-zone.ts";
import type { WorkspacesConfig } from "./workspaces.ts";

const READ_TOOLS = new Set(["read", "ls", "show_image", "deliver_files"]);
const WRITE_TOOLS = new Set(["edit", "write"]);
const PATH_TOOLS = new Set([...READ_TOOLS, ...WRITE_TOOLS]);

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
}

interface PathBoundaryResult {
	action: PermissionAction;
	patternText: string | null;
	outside: boolean;
	boundary?: PermissionAuditEntry["boundary"];
}

function evaluatePathBoundary(
	toolName: string,
	matchText: string | null,
	base: string | undefined,
	projectRoot: string | null,
	action: PermissionAction,
	config: ReturnType<PermissionEvalDeps["loadConfig"]>,
	deps: PermissionEvalDeps,
): PathBoundaryResult {
	let nextAction = action;
	let patternText: string | null = matchText;
	let outside = false;
	let boundary: PermissionAuditEntry["boundary"];
	if (!PATH_TOOLS.has(toolName) || !matchText) return { action: nextAction, patternText, outside };
	const abs = toolTargetPath(matchText, base);
	if (abs !== null && isTemporaryPath(abs)) {
		patternText = abs;
		if (nextAction === "allow") {
			nextAction = config.outside.temporary;
			if (nextAction !== "allow") boundary = "temporary";
		}
	} else if (projectRoot && abs !== null) {
		const roots = [projectRoot, ...(deps.loadWorkspaces().projects[projectRoot]?.roots ?? [])];
		const inside = roots.some((root) => {
			const rel = relative(root, abs);
			return !rel.startsWith("..") && !isAbsolute(rel);
		});
		patternText = abs;
		if (!inside) {
			outside = true;
			if (nextAction === "allow") {
				nextAction = READ_TOOLS.has(toolName) ? config.outside.read : config.outside.write;
			}
			if (nextAction !== "allow") boundary = READ_TOOLS.has(toolName) ? "outside-read" : "outside-write";
		}
	}
	return { action: nextAction, patternText, outside, boundary };
}

async function allowProjectOrTaskWrite(
	event: ToolCallEvent,
	ctx: ExtensionContext,
	config: ReturnType<PermissionEvalDeps["loadConfig"]>,
	deps: PermissionEvalDeps,
	opts: { projectRoot: string | null; patternText: string | null; outside: boolean; mode: PermissionMode },
): Promise<boolean> {
	if (!WRITE_TOOLS.has(event.toolName) || !opts.patternText || config.rules[event.toolName] !== "ask") {
		return false;
	}
	const { projectRoot, patternText, outside, mode } = opts;
	if (
		config.autoApproveProjectEdits &&
		!deps.manualProjectEdits() &&
		(mode as string) !== "strict" &&
		projectRoot &&
		!outside &&
		(!isTemporaryPath(patternText) || config.outside.temporary === "allow") &&
		(await realpath(projectRoot).then(
			(root) => taskWriteAllowed([root], patternText),
			() => false,
		))
	) {
		deps.audit.record({
			t: new Date().toISOString(),
			sessionId: ctx.sessionManager?.getSessionId(),
			tool: event.toolName,
			action: "ask",
			text: `[automatic-project-edit] ${patternText}`.slice(0, 500),
			cwd: ctx.cwd,
		});
		return true;
	}
	return false;
}

async function promptForPermission(
	event: ToolCallEvent,
	ctx: ExtensionContext,
	deps: PermissionEvalDeps,
	opts: {
		projectRoot: string | null;
		input: Record<string, unknown>;
		isPath: boolean;
		matchText: string | null;
		patternText: string | null;
		bashResult: { command: string; segment: string } | null;
		irreversible: ReturnType<typeof irreversibleCommand>;
		pending: string[] | null;
	},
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
		target ?? JSON.stringify(input).slice(0, 500),
	]
		.filter(Boolean)
		.join("\n\n");
	const meta: PermissionRequestMeta = {
		kind: isPath ? "path" : "command",
		...(irreversible || bashAsk?.sessionOnly ? { sessionOnly: true } : {}),
	};
	let allowed = false;
	try {
		allowed = deps.confirm
			? await deps.confirm(title, detail, meta)
			: await confirmViaUi(ctx, title, detail, meta, {
					agentDir: deps.agentDir,
					projectRoot,
					sessionAllowed: deps.sessionAllowed,
				});
	} catch {
		allowed = false;
	}
	if (allowed) return;
	return {
		block: true,
		reason: `User denied this ${event.toolName} call (${title}). Do not retry the same action; ask the user or find another approach.`,
	};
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
	return { bashResult, action, irreversible };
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
	},
): Promise<{ block: boolean; reason: string } | undefined> {
	const remembered =
		(opts.projectRoot && !opts.irreversible && deps.loadWorkspaces().projects[opts.projectRoot]?.allowed) ||
		[];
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
	const ctxTaint = readCtxTaintContext(ctx);
	const trustTier = deps.trustTier?.() ?? ctxTaint?.trustTier;
	const tainted = deps.tainted?.() ?? ctxTaint?.tainted ?? (Boolean(trustTier) && trustTier !== "internal");
	if (!tainted && (!trustTier || trustTier === "internal")) return undefined;
	const taintSources = deps.taintSources?.() ?? ctxTaint?.taintSources ?? [];
	const interactive =
		deps.interactive?.() !== false &&
		ctxTaint?.interactive !== false &&
		(ctxTaint?.interactive === true || deps.interactive?.() === true);
	const decision = guardTaintedToolCall(event, {
		tainted: true,
		...(trustTier ? { trustTier } : {}),
		taintSources,
		interactive,
		projectRoot,
		cwd: ctx.cwd,
		mode: deps.getMode(),
	});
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
	const meta: PermissionRequestMeta = { kind: "command", explicit: true, sessionOnly: true };
	let allowed = false;
	try {
		allowed = deps.confirm
			? await deps.confirm(title, decision.reason, meta)
			: await confirmViaUi(ctx, title, decision.reason, meta, {
					agentDir: deps.agentDir,
					projectRoot,
					sessionAllowed: deps.sessionAllowed,
				});
	} catch {
		allowed = false;
	}
	if (allowed) return undefined;
	return { block: true, reason: decision.reason };
}

export async function evaluatePermissionCall(
	event: ToolCallEvent,
	ctx: ExtensionContext,
	deps: PermissionEvalDeps,
): Promise<{ block: boolean; reason: string } | undefined> {
	const projectRoot = deps.projectRoot();
	const harnessGuard = await guardHarnessConfigToolCall(event, ctx, deps, projectRoot);
	if (harnessGuard) return harnessGuard;
	const bot = await guardBotToolCall(event, ctx, deps.agentDir, projectRoot);
	if (bot) return bot;
	const tainted = await applyTaintGuard(event, ctx, deps, projectRoot);
	if (tainted) return tainted;
	const runDir = await applyRunDirGuard(event, ctx, deps, projectRoot);
	if (runDir) return runDir;
	const config = deps.loadConfig();
	if (!config.enabled) return;

	const mode = deps.getMode();
	const fullAccess = mode === "fullAccess";
	const input = (event.input ?? {}) as Record<string, unknown>;
	const matchText = matchTextFor(event.toolName, input);
	const base: string | undefined = projectRoot ?? ctx.cwd;
	const rmExempt = (seg: string): PermissionAction | null =>
		isRmSegment(seg) && rmSegmentExempt(seg, base) ? config.outside.temporary : null;
	const {
		bashResult,
		action: initAction,
		irreversible,
	} = resolveBaseRuleAction(event, matchText, config, rmExempt, deps);
	if (initAction === "deny") {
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
			bashResult?.segment ?? matchText ?? JSON.stringify(input),
		);
		return;
	}
	const isPath = PATH_TOOLS.has(event.toolName);
	const bound = evaluatePathBoundary(event.toolName, matchText, base, projectRoot, initAction, config, deps);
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
		projectRoot,
		fullAccess,
		isPath,
		matchText,
		input,
		bashResult,
		irreversible,
		rmExempt,
	});
}
