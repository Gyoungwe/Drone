import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { toolTargetPath } from "./paths.ts";

export interface TaintContext {
	readonly tainted?: boolean;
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
]);

const WRITE_TOOLS = new Set([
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

const PATH_INPUT_KEYS = [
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

function realpathNative(targetPath: string): string {
	return typeof realpathSync.native === "function"
		? realpathSync.native(targetPath)
		: realpathSync(targetPath);
}

function canonicalizeTargetSync(targetPath: string): string | undefined {
	let cursor = resolve(targetPath);
	const suffix: string[] = [];
	for (;;) {
		try {
			return resolve(realpathNative(cursor), ...suffix);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
			try {
				lstatSync(cursor);
				// Dangling symlink: never treat as an ordinary non-existent file.
				return undefined;
			} catch (missing) {
				if ((missing as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
			}
			const parent = dirname(cursor);
			if (parent === cursor) return undefined;
			suffix.unshift(basename(cursor));
			cursor = parent;
		}
	}
}

function isInsideRoot(root: string, target: string): boolean {
	const fold = process.platform === "win32" || process.platform === "darwin";
	const a = fold ? root.toLowerCase() : root;
	const b = fold ? target.toLowerCase() : target;
	const rel = relative(a, b);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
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
	if (WRITE_TOOLS.has(normalizedTool)) return classifyWriteRisk(input, context);
	return "unknown";
}

/**
 * Mode-independent taint gate: runs even in `fullAccess` mode.
 * Returns `undefined` when untainted or when the tool is a safe read-only / in-workspace non-sensitive call.
 * For high-risk or unknown tools under taint, returns `ask` in interactive sessions and `deny` in unattended sessions.
 */
export function guardTaintedToolCall(
	event: { toolName: string; input?: unknown },
	context: TaintContext | undefined,
): TaintGuardDecision | undefined {
	if (context?.tainted !== true) return undefined;
	const input =
		event.input && typeof event.input === "object" ? (event.input as Record<string, unknown>) : {};
	const category = classifyTaintedRisk(event.toolName, input, context);
	if (!category) return undefined;

	const sources = normalizeSources(context.taintSources);
	const sourceText = sources.length > 0 ? sources.join(", ") : "unverified external input";
	const action = context.interactive === true ? "ask" : "deny";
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
