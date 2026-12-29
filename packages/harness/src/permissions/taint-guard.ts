import { lstatSync } from "node:fs";
import {
	CURATED_API_TOOL_NAMES,
	isCuratedApiSource,
	type McpToolPolicyMeta,
	mergeTrustTiers,
	resolveTrustTier,
	shouldHardDenyTaintedMcpWrite,
	type TaintTrustTier,
} from "@gyoungwe/drone-contracts/permissions";
import { canonicalizeTargetSync, isInsideRoot, toolTargetPath } from "./paths.ts";

export { CURATED_API_TOOL_NAMES, isCuratedApiSource, mergeTrustTiers, resolveTrustTier, type TaintTrustTier };

export interface TaintContext {
	readonly tainted?: boolean;
	readonly trustTier?: TaintTrustTier;
	readonly taintSources?: readonly string[];
	readonly interactive?: boolean;
	readonly projectRoot?: string | null;
	readonly cwd?: string;
	readonly mode?: string;
}

export type TaintRiskCategory = "exec" | "egress" | "outside-write" | "sensitive-write" | "unknown";

export interface TaintGuardDecision {
	readonly action: "ask" | "deny";
	readonly category: TaintRiskCategory;
	readonly reason: string;
	readonly sources: readonly string[];
}

export const TAINT_CONTEXT_PROP = "__droneTaintContext";

const HARD_DENY_TAINTED_TOOLS = new Set([
	"harness_apply_override",
	"harness_reset",
	"ui_propose_customization",
	"ui_apply_customization",
	"ui_reset_customization",
	"ui_import_view",
]);

const SAFE_READONLY_TOOLS = new Set([
	"read",
	"ls",
	"find",
	"grep",
	"glob",
	"show_image",
	"deliver_files",
	"read_tool_output",
	"harness_recall",
	"load_skill",
	"tool_search",
	"bot_roster",
	"item_list",
	"item_show",
	"handoff_report",
	"bot_report",
	"bot_report_done",
	"bot_ask_parent",
	"contact_supervisor",
	"ui_inspect_customization",
]);

export const WRITE_TOOL_NAMES = new Set([
	"write",
	"edit",
	"notebook_edit",
	"patch",
	"apply_patch",
	"multi_edit",
	"write_file",
	"edit_file",
	"create_file",
	"append_file",
	"delete_file",
	"remove_file",
	"rename_file",
	"move_file",
	"unlink",
	"str_replace_editor",
]);

export const PATH_INPUT_KEYS = [
	"path",
	"filePath",
	"file_path",
	"targetPath",
	"target_path",
	"destination",
	"dest",
	"source",
	"src",
	"oldPath",
	"old_path",
	"newPath",
	"new_path",
	"from",
	"to",
] as const;

const EXEC_TOOL_PATTERN =
	/^(?:bash|shell|exec|run_command|direct_job|submit_job|compute_run|run_script|run_code|codemode|terminal|pty)$|(?:^|[_:-])(?:bash|shell|exec|command|direct_job|submit_job|run_code|codemode|terminal|pty|spawn)(?:$|[_:-])/iu;

const EGRESS_TOOL_PATTERN =
	/^(?:web_fetch|web_search|fetch|http_request|curl|wget|upload|send_email|webhook|browser|ssh|scp|rsync)$|(?:^|[_:-])(?:fetch|http|curl|wget|egress|webhook|upload|send_email|browser|ssh|scp|rsync)(?:$|[_:-])/iu;

const SENSITIVE_PATH_PATTERNS = [
	/(?:^|\/)\.pi(?:\/|$)/iu,
	/(?:^|\/)\.ssh(?:\/|$)/iu,
	/(?:^|\/)\.aws(?:\/|$)/iu,
	/(?:^|\/)\.gnupg(?:\/|$)/iu,
	/(?:^|\/)\.azure(?:\/|$)/iu,
	/(?:^|\/)\.git(?:\/|$)/iu,
	/(?:^|\/)\.env(?:\.[^/]+)?$/iu,
	/(?:^|\/)(?:\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.bashrc|\.zshrc|\.zprofile|\.profile|\.bash_profile)$/iu,
	/(?:^|\/)(?:auth|credentials|permissions|settings|bot-approvals|review-policy|workspaces|trust|models)\.json$/iu,
	/(?:^|\/)\.?mcp[^/]*\.json$/iu,
	/(?:^|\/)(?:id_(?:rsa|ed25519)[^/]*|[^/]*\.(?:pem|key|p12|pfx))$/iu,
	/^(?:[a-z]:\/(?:windows|program files(?: \(x86\))?)|\/(?:etc|usr|bin|sbin|system|library))(?:\/|$)/iu,
];

function normalizeSources(sources: readonly string[] | undefined): string[] {
	if (!Array.isArray(sources)) return [];
	return sources
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.trim().slice(0, 120))
		.slice(0, 8);
}

function isSensitivePath(targetPath: string): boolean {
	const normalized = targetPath.replaceAll("\\", "/");
	return SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

function extractPathsFromInput(input: Record<string, unknown>): string[] {
	const paths: string[] = [];
	for (const key of PATH_INPUT_KEYS) {
		const value = input[key];
		if (typeof value === "string" && value.trim()) paths.push(value.trim());
	}
	return paths;
}

function classifyWriteRisk(
	input: Record<string, unknown>,
	context: TaintContext,
): TaintRiskCategory | undefined {
	const rawPaths = extractPathsFromInput(input);
	const base = context.projectRoot ?? context.cwd;
	if (rawPaths.length === 0 || !base) return "outside-write";
	const canonicalBase = canonicalizeTargetSync(base);
	if (!canonicalBase) return "outside-write";

	for (const rawPath of rawPaths) {
		let resolved: string | null;
		try {
			resolved = toolTargetPath(rawPath, base);
		} catch {
			return "outside-write";
		}
		if (!resolved) return "outside-write";
		const canonicalTarget = canonicalizeTargetSync(resolved);
		if (!canonicalTarget) return "outside-write";
		if (isSensitivePath(resolved) || isSensitivePath(canonicalTarget)) return "sensitive-write";
		if (!isInsideRoot(canonicalBase, canonicalTarget)) return "outside-write";
		try {
			if (lstatSync(canonicalTarget).nlink > 1) return "outside-write";
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "outside-write";
		}
	}
	return undefined;
}

function classifyTaintedRisk(
	toolName: string,
	input: Record<string, unknown>,
	context: TaintContext,
): TaintRiskCategory | undefined {
	const normalizedTool = toolName.trim().toLowerCase();
	if (!normalizedTool) return "unknown";
	if (SAFE_READONLY_TOOLS.has(normalizedTool)) return undefined;
	if (EXEC_TOOL_PATTERN.test(normalizedTool)) return "exec";
	if (EGRESS_TOOL_PATTERN.test(normalizedTool)) return "egress";
	if (WRITE_TOOL_NAMES.has(normalizedTool)) return classifyWriteRisk(input, context);
	return "unknown";
}

const CAPABILITY_ACQUIRE_READONLY_ACTIONS = new Set(["inspect_catalog", "search", "preview_skill"]);

function guardCapabilityAcquireTaint(
	input: Record<string, unknown>,
	interactive: boolean,
	sources: readonly string[],
	sourceText: string,
): TaintGuardDecision | undefined {
	const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
	if (CAPABILITY_ACQUIRE_READONLY_ACTIONS.has(action)) return undefined;
	if (action === "propose") {
		const decision = interactive ? "ask" : "deny";
		return {
			action: decision,
			category: "sensitive-write",
			reason:
				decision === "ask"
					? `Taint guard requires explicit human confirmation before capability_acquire(propose) in a tainted session (sources: ${sourceText}).`
					: `Blocked by taint guard (fail-closed in unattended session): capability_acquire(propose) is denied while tainted by ${sourceText}.`,
			sources,
		};
	}
	return {
		action: "deny",
		category: "sensitive-write",
		reason: `Blocked by taint guard: capability_acquire(${action || "unknown"}) write action is denied while tainted by ${sourceText}.`,
		sources,
	};
}

/**
 * Mode-independent taint gate: runs even in `fullAccess` mode.
 * Returns `undefined` when untainted or when the tool is a safe read-only / in-workspace non-sensitive call.
 * For high-risk or unknown tools under taint, returns `ask` in interactive sessions and `deny` in unattended sessions.
 */
export function guardTaintedToolCall(
	event: { toolName: string; input?: unknown },
	context: TaintContext | undefined,
	mcpToolMeta?: McpToolPolicyMeta,
): TaintGuardDecision | undefined {
	const trustTier = resolveTrustTier(context);
	// Security invariant: BOTH `curated_api` and `untrusted` remain strictly gated by taint-guard.
	if (context?.tainted !== true && trustTier === "internal") return undefined;
	const input =
		event.input && typeof event.input === "object" ? (event.input as Record<string, unknown>) : {};
	const normalizedTool = event.toolName.trim().toLowerCase();
	const sources = normalizeSources(context?.taintSources);
	const sourceText = sources.length > 0 ? sources.join(", ") : "unverified external input";
	if (HARD_DENY_TAINTED_TOOLS.has(normalizedTool)) {
		return {
			action: "deny",
			category: "sensitive-write",
			reason: `Blocked by taint guard: ${event.toolName} is unconditionally denied while tainted by ${sourceText}.`,
			sources,
		};
	}
	if (normalizedTool === "capability_acquire") {
		return guardCapabilityAcquireTaint(input, context?.interactive === true, sources, sourceText);
	}
	if (shouldHardDenyTaintedMcpWrite(event.toolName, mcpToolMeta, undefined, input)) {
		return {
			action: "deny",
			category: "exec",
			reason: `Blocked by taint guard (fail-closed desktop/MCP write protection): ${event.toolName} is denied while tainted by ${sourceText}.`,
			sources,
		};
	}
	const category = classifyTaintedRisk(event.toolName, input, context ?? {});
	if (!category) return undefined;

	const action = context?.interactive === true ? "ask" : "deny";
	const reason =
		action === "ask"
			? `Taint guard requires explicit human confirmation before running ${event.toolName} (${category}) in a tainted session (sources: ${sourceText}).`
			: `Blocked by taint guard (fail-closed in unattended session): ${event.toolName} (${category}) is denied while tainted by ${sourceText}.`;
	return { action, category, reason, sources };
}

export function readCtxTaintContext(ctx: unknown): TaintContext | undefined {
	if (!ctx || typeof ctx !== "object") return undefined;
	const raw = (ctx as Record<string, unknown>)[TAINT_CONTEXT_PROP];
	if (!raw || typeof raw !== "object") return undefined;
	return raw as TaintContext;
}

export function resolveEffectiveTaint(
	dep: Pick<TaintContext, "tainted" | "trustTier" | "taintSources">,
	ctxTaint: TaintContext | undefined,
): { readonly trustTier: TaintTrustTier; readonly taintSources: readonly string[] } {
	const trustTier = mergeTrustTiers(resolveTrustTier(dep), resolveTrustTier(ctxTaint));
	const taintSources = [...new Set([...(dep.taintSources ?? []), ...(ctxTaint?.taintSources ?? [])])];
	return { trustTier, taintSources };
}

export function buildEffectiveTaintContext(
	deps: {
		readonly tainted?: () => boolean;
		readonly trustTier?: () => TaintTrustTier | undefined;
		readonly taintSources?: () => readonly string[];
		readonly interactive?: () => boolean;
		readonly getMode: () => string;
	},
	ctx: { readonly cwd?: string },
	projectRoot: string | null,
): TaintContext | undefined {
	const ctxTaint = readCtxTaintContext(ctx);
	const { trustTier, taintSources } = resolveEffectiveTaint(
		{ tainted: deps.tainted?.(), trustTier: deps.trustTier?.(), taintSources: deps.taintSources?.() },
		ctxTaint,
	);
	if (trustTier === "internal") return undefined;
	const interactive =
		deps.interactive?.() !== false &&
		ctxTaint?.interactive !== false &&
		(ctxTaint?.interactive === true || deps.interactive?.() === true);
	return {
		tainted: true,
		trustTier,
		taintSources,
		interactive,
		projectRoot,
		cwd: ctx.cwd,
		mode: deps.getMode(),
	};
}
