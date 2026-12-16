import { isAbsolute, relative, sep } from "node:path";
import { toolTargetPath } from "./paths.ts";

export interface TaintContext {
	readonly tainted?: boolean;
	readonly taintSources?: readonly string[];
	readonly interactive?: boolean;
	readonly projectRoot?: string | null;
	readonly cwd?: string;
	readonly mode?: string;
}

export type TaintRiskCategory = "exec" | "egress" | "outside-write" | "sensitive-write";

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
]);

const WRITE_TOOLS = new Set(["write", "edit", "notebook_edit", "patch", "delete_file", "remove_file"]);

const EXEC_TOOL_PATTERN =
	/^(?:bash|shell|exec|run_command|direct_job|submit_job|compute_run|run_script)$|(?:^|_)(?:bash|shell|exec|command|direct_job|submit_job)(?:$|_)/iu;

const EGRESS_TOOL_PATTERN =
	/^(?:web_fetch|fetch|http_request|curl|wget|upload|send_email|webhook)$|(?:^|_)(?:fetch|http|curl|wget|egress|webhook|upload|send_email)(?:$|_)/iu;

const SENSITIVE_PATH_PATTERNS = [
	/(?:^|\/)\.pi(?:\/|$)/iu,
	/(?:^|\/)\.ssh(?:\/|$)/iu,
	/(?:^|\/)\.aws(?:\/|$)/iu,
	/(?:^|\/)\.gnupg(?:\/|$)/iu,
	/(?:^|\/)\.git\/(?:hooks|config)(?:\/|$)/iu,
	/(?:^|\/)\.env(?:\.[^/]+)?$/iu,
	/(?:^|\/)(?:\.npmrc|\.netrc|\.pypirc)$/iu,
	/(?:^|\/)(?:auth|credentials|permissions|settings|bot-approvals)\.json$/iu,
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

function isInsideRoot(root: string, target: string): boolean {
	const fold = process.platform === "win32" || process.platform === "darwin";
	const a = fold ? root.toLowerCase() : root;
	const b = fold ? target.toLowerCase() : target;
	const rel = relative(a, b);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function extractPathFromInput(input: Record<string, unknown>): string | undefined {
	for (const key of ["path", "filePath", "file_path", "targetPath", "destination"]) {
		const value = input[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function classifyTaintedRisk(
	toolName: string,
	input: Record<string, unknown>,
	context: TaintContext,
): TaintRiskCategory | undefined {
	if (SAFE_READONLY_TOOLS.has(toolName)) return undefined;
	if (EXEC_TOOL_PATTERN.test(toolName)) return "exec";
	if (EGRESS_TOOL_PATTERN.test(toolName)) return "egress";
	if (!WRITE_TOOLS.has(toolName)) return undefined;

	const rawPath = extractPathFromInput(input);
	if (!rawPath) return "outside-write";
	const base = context.projectRoot ?? context.cwd;
	const resolved = toolTargetPath(rawPath, base);
	if (!resolved) return "outside-write";
	if (isSensitivePath(resolved)) return "sensitive-write";
	if (base && !isInsideRoot(base, resolved)) return "outside-write";
	return undefined;
}

/**
 * Mode-independent taint gate: runs even in `fullAccess` mode.
 * Returns `undefined` when untainted or when the tool is a safe read-only / in-workspace non-sensitive call.
 * For high-risk side effects under taint, returns `ask` in interactive sessions and `deny` in unattended sessions.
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
