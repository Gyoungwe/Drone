/** Fail-closed MCP tool permission grading based on annotations and server-level `requiresWriteApproval`. */

export interface McpToolAnnotations {
	readonly readOnlyHint?: boolean;
	readonly destructiveHint?: boolean;
	readonly idempotentHint?: boolean;
	readonly openWorldHint?: boolean;
}

export interface McpToolPolicyMeta {
	readonly annotations?: McpToolAnnotations;
	readonly requiresWriteApproval?: boolean;
	/** Exact MCP server name (e.g. from Pi `ToolInfo.namespace`), resolving multi-`__` & truncation ambiguity. */
	readonly serverName?: string;
	/** Untruncated MCP tool segment (e.g. from Pi `ToolInfo.label`), used when `toolName` is hash-truncated. */
	readonly toolNameSegment?: string;
}

export interface ParsedMcpToolName {
	readonly server: string;
	readonly canonicalServer: string;
	readonly tool: string;
}

export interface McpToolPolicyDecision {
	readonly action: "allow" | "ask";
	readonly sessionOnly: boolean;
	readonly server: string;
	readonly tool: string;
	readonly reason: string;
}

/** Canonical MCP server names that always require write approval by default. */
export const DEFAULT_WRITE_APPROVAL_MCP_SERVERS: readonly string[] = ["agent-desktop", "computer-use"];

const DEFAULT_WRITE_APPROVAL_SET: ReadonlySet<string> = new Set(DEFAULT_WRITE_APPROVAL_MCP_SERVERS);

/** Strictly read-only MCP tool verbs allowed when `readOnlyHint` is omitted and `destructiveHint !== true`. */
const READ_ONLY_MCP_TOOL_NAMES: ReadonlySet<string> = new Set([
	"status",
	"permissions",
	"list_windows",
	"list_apps",
	"list_displays",
	"list_screens",
	"get_tree",
	"get_window",
	"get_app",
	"get_app_state",
	"get_bounds",
	"get_text",
	"get_element",
	"get",
	"wait",
	"snapshot",
	"screenshot",
	"capture_screen",
	"inspect",
	"find",
	"find_elements",
	"query",
	"read_tree",
	"version",
	"health",
]);

const FOCUS_STEAL_TOOL_VERBS = new Set(["focus_window", "focus", "activate", "raise", "bring_to_front"]);
const FOCUS_STEAL_PARAM_KEYS = new Set(["headed", "activate", "focus", "raise", "bringtofront"]);
const FOCUS_STEAL_TRUTHY_STR_RE = /^(?:true|1|yes)$/iu;
const FOCUS_STEAL_CLI_FLAG_RE =
	/^--(?:headed(?:=(?:true|1|yes))?|activate|focus|raise|bring[-_]to[-_]front)$/iu;

export interface DesktopFocusStealDecision {
	readonly block: true;
	readonly kind: "focus-param" | "focus-tool";
	readonly server: string;
	readonly tool: string;
	readonly reason: string;
}

/**
 * Matches `agent-desktop` / `agent_desktop` binary, package, directory path segment
 * (e.g. `node .../agent-desktop/bin/cli.js`), or wrapper script (e.g. `run-agent-desktop.sh`).
 */
const AGENT_DESKTOP_TOKEN_RE = /(?:^|[/\\:@=\s"'._-])agent[-_]desktop(?:$|[/\\@#:\s"'._-])/iu;

function matchesAgentDesktopToken(value: unknown): boolean {
	if (typeof value !== "string") return false;
	const trimmed = value.trim();
	return trimmed.length > 0 && AGENT_DESKTOP_TOKEN_RE.test(trimmed);
}

/** True when a raw `mcp.json` server config explicitly sets `requiresWriteApproval` or runs `agent-desktop`. */
export function isWriteApprovalMcpServerConfig(raw: Record<string, unknown>): boolean {
	if (raw.requiresWriteApproval === true) return true;
	if (matchesAgentDesktopToken(raw.command)) return true;
	return Array.isArray(raw.args) && raw.args.some((arg) => matchesAgentDesktopToken(arg));
}

/** Canonicalizes an MCP server name (`agent_desktop` -> `agent-desktop`). */
export function canonicalMcpServerName(server: string): string {
	return server.trim().toLowerCase().replaceAll("_", "-");
}

/**
 * Returns every valid `(server, tool)` split of `mcp__<server>__<tool>` when `__` appears more than once.
 * Index 0 is the standard first-delimiter split; additional entries cover server names containing `__`.
 */
export function parseMcpToolNameCandidates(toolName: string): ParsedMcpToolName[] {
	const trimmed = toolName.trim();
	if (!trimmed.toLowerCase().startsWith("mcp__")) return [];
	const rest = trimmed.slice(5);
	const out: ParsedMcpToolName[] = [];
	let from = 0;
	while (from < rest.length) {
		const sep = rest.indexOf("__", from);
		if (sep < 0) break;
		if (sep > 0) {
			const server = rest.slice(0, sep).trim();
			const tool = rest.slice(sep + 2).trim();
			if (server && tool) {
				out.push({ server, canonicalServer: canonicalMcpServerName(server), tool });
			}
		}
		from = sep + 2;
	}
	return out;
}

/** Parses `mcp__<server>__<tool>` into server and tool segments; returns null for non-MCP tools. */
export function parseMcpToolName(toolName: string): ParsedMcpToolName | null {
	return parseMcpToolNameCandidates(toolName)[0] ?? null;
}

/** True when the MCP server requires fail-closed write approval by default or via extra config. */
export function isWriteApprovalMcpServer(
	server: string,
	extraServers?: ReadonlySet<string> | readonly string[],
): boolean {
	const canon = canonicalMcpServerName(server);
	if (DEFAULT_WRITE_APPROVAL_SET.has(canon)) return true;
	if (!extraServers) return false;
	if (Array.isArray(extraServers)) {
		return extraServers.some((item) => canonicalMcpServerName(item) === canon);
	}
	for (const item of extraServers) {
		if (canonicalMcpServerName(item) === canon) return true;
	}
	return false;
}

/** Returns true ONLY when an MCP tool is explicitly read-only (never if `destructiveHint === true`). */
function normalizeBareToolVerb(toolSegment: string): string {
	return toolSegment
		.trim()
		.toLowerCase()
		.replaceAll("-", "_")
		.replace(/^desktop_/u, "");
}

export function isExplicitlyReadOnlyMcpTool(toolSegment: string, annotations?: McpToolAnnotations): boolean {
	if (annotations?.destructiveHint === true) return false;
	if (annotations?.readOnlyHint === true) return true;
	if (annotations?.readOnlyHint === false) return false;
	const normalized = toolSegment.trim().toLowerCase().replaceAll("-", "_");
	return (
		READ_ONLY_MCP_TOOL_NAMES.has(normalized) ||
		READ_ONLY_MCP_TOOL_NAMES.has(normalizeBareToolVerb(toolSegment))
	);
}

function gradeCandidate(
	toolName: string,
	parsed: ParsedMcpToolName,
	annotations: McpToolAnnotations | undefined,
): McpToolPolicyDecision {
	if (annotations?.destructiveHint === true) {
		return {
			action: "ask",
			sessionOnly: true,
			server: parsed.canonicalServer,
			tool: parsed.tool,
			reason: `MCP tool ${toolName} is marked destructive (destructiveHint=true) and requires session-scoped human approval.`,
		};
	}
	if (isExplicitlyReadOnlyMcpTool(parsed.tool, annotations)) {
		return {
			action: "allow",
			sessionOnly: false,
			server: parsed.canonicalServer,
			tool: parsed.tool,
			reason: `Read-only MCP tool on ${parsed.canonicalServer}.`,
		};
	}
	const launchHint = normalizeBareToolVerb(parsed.tool) === "launch" ? " 启动应用可能会切换前台窗口。" : "";
	return {
		action: "ask",
		sessionOnly: true,
		server: parsed.canonicalServer,
		tool: parsed.tool,
		reason: `MCP server "${parsed.canonicalServer}" requires write approval for non-read-only or unannotated tool "${parsed.tool}" (session-only approval).${launchHint}`,
	};
}

const TRUNCATED_HASH_SUFFIX_RE = /_[0-9a-f]{8}$/iu;
const MIN_TRUNCATED_PREFIX_LEN = 16;

/**
 * Matches a Pi 64-char hash-truncated `mcp__<prefix>_<8hex>` tool name (or any `mcp__*` name missing
 * a second `__` delimiter) against known write-approval server names.
 */
export function matchTruncatedWriteApprovalServer(
	toolName: string,
	extraServers?: ReadonlySet<string> | readonly string[],
): string | undefined {
	const trimmed = toolName.trim();
	if (!trimmed.toLowerCase().startsWith("mcp__")) return undefined;
	const rest = trimmed.slice(5);
	const isHashTruncated = trimmed.length === 64 && TRUNCATED_HASH_SUFFIX_RE.test(rest);
	const hasNoSecondDelim = !rest.includes("__");
	if (!isHashTruncated && !hasNoSecondDelim) return undefined;
	const prefix = isHashTruncated ? rest.slice(0, -9) : rest;
	const canonPrefix = canonicalMcpServerName(prefix);
	if (canonPrefix.length < MIN_TRUNCATED_PREFIX_LEN) return undefined;
	const pool: string[] = [...DEFAULT_WRITE_APPROVAL_MCP_SERVERS];
	if (extraServers) {
		for (const item of extraServers) pool.push(canonicalMcpServerName(item));
	}
	for (const server of pool) {
		if (!server) continue;
		if (server === canonPrefix || server.startsWith(canonPrefix) || canonPrefix.startsWith(`${server}--`)) {
			return server;
		}
	}
	return undefined;
}

/** Grades an MCP tool call under fail-closed write-approval rules. */
export function evaluateMcpToolPolicy(
	toolName: string,
	meta?: McpToolPolicyMeta,
	extraWriteApprovalServers?: ReadonlySet<string> | readonly string[],
): McpToolPolicyDecision | undefined {
	const trimmed = toolName.trim();
	if (!trimmed.toLowerCase().startsWith("mcp__")) return undefined;
	const candidates = parseMcpToolNameCandidates(trimmed);
	const isDestructive = meta?.annotations?.destructiveHint === true;
	const explicitServer = meta?.serverName?.trim();
	const explicitTool = meta?.toolNameSegment?.trim();

	if (explicitServer) {
		const canon = canonicalMcpServerName(explicitServer);
		const requiresApproval =
			meta?.requiresWriteApproval === true ||
			isWriteApprovalMcpServer(explicitServer, extraWriteApprovalServers);
		if (!requiresApproval && !isDestructive) return undefined;
		const exact = candidates.find((c) => c.canonicalServer === canon);
		const parsed: ParsedMcpToolName = {
			server: explicitServer,
			canonicalServer: canon,
			tool: explicitTool || exact?.tool || "",
		};
		return gradeCandidate(toolName, parsed, meta?.annotations);
	}

	let allowDecision: McpToolPolicyDecision | undefined;
	for (const parsed of candidates) {
		const requiresApproval =
			meta?.requiresWriteApproval === true ||
			isWriteApprovalMcpServer(parsed.server, extraWriteApprovalServers);
		if (!requiresApproval && !isDestructive) continue;
		const decision = gradeCandidate(
			toolName,
			explicitTool ? { ...parsed, tool: explicitTool } : parsed,
			meta?.annotations,
		);
		if (decision.action === "ask") return decision;
		allowDecision ??= decision;
	}

	const truncatedServer = matchTruncatedWriteApprovalServer(trimmed, extraWriteApprovalServers);
	if (
		truncatedServer ||
		(candidates.length === 0 && (isDestructive || meta?.requiresWriteApproval === true))
	) {
		const server = truncatedServer ?? trimmed.slice(5);
		const decision = gradeCandidate(
			toolName,
			{ server, canonicalServer: canonicalMcpServerName(server), tool: explicitTool ?? "" },
			meta?.annotations,
		);
		if (decision.action === "ask") return decision;
		allowDecision ??= decision;
	}
	return allowDecision;
}

/**
 * True when a tainted session MUST hard-deny (fail-closed, even under `fullAccess` + interactive)
 * an MCP write/interactive/destructive action (preventing prompt-injection desktop takeover).
 */
export function shouldHardDenyTaintedMcpWrite(
	toolName: string,
	meta?: McpToolPolicyMeta,
	extraWriteApprovalServers?: ReadonlySet<string> | readonly string[],
): boolean {
	const decision = evaluateMcpToolPolicy(toolName, meta, extraWriteApprovalServers);
	return decision?.action === "ask";
}

function isTruthyFocusValue(value: unknown): boolean {
	return (
		value === true ||
		value === 1 ||
		(typeof value === "string" && FOCUS_STEAL_TRUTHY_STR_RE.test(value.trim()))
	);
}

function hasFocusStealInputParam(input: unknown, depth = 0, seen = new WeakSet<object>()): boolean {
	if (depth > 4) return true;
	if (input == null) return false;
	if (typeof input === "string") {
		return input
			.trim()
			.split(/\s+/u)
			.some((token) => FOCUS_STEAL_CLI_FLAG_RE.test(token));
	}
	if (typeof input !== "object") return false;
	if (seen.has(input)) return false;
	seen.add(input);
	if (Array.isArray(input)) {
		return input.some((item) => hasFocusStealInputParam(item, depth + 1, seen));
	}
	for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
		const normKey = key.trim().toLowerCase().replaceAll(/[-_]/gu, "");
		if (FOCUS_STEAL_PARAM_KEYS.has(normKey) && isTruthyFocusValue(value)) return true;
		if (hasFocusStealInputParam(value, depth + 1, seen)) return true;
	}
	return false;
}

function resolveDesktopGuardTarget(
	trimmed: string,
	meta?: McpToolPolicyMeta,
): { readonly server: string; readonly tool: string } | undefined {
	const candidates = parseMcpToolNameCandidates(trimmed);
	const explicitCanon = meta?.serverName?.trim() ? canonicalMcpServerName(meta.serverName) : undefined;
	const explicitTool = meta?.toolNameSegment?.trim();
	if (explicitCanon && (DEFAULT_WRITE_APPROVAL_SET.has(explicitCanon) || meta?.requiresWriteApproval)) {
		return {
			server: explicitCanon,
			tool: explicitTool || candidates.find((c) => c.canonicalServer === explicitCanon)?.tool || "",
		};
	}
	const hit = candidates.find((item) => DEFAULT_WRITE_APPROVAL_SET.has(item.canonicalServer));
	if (hit) return { server: hit.canonicalServer, tool: explicitTool || hit.tool };
	const truncated = matchTruncatedWriteApprovalServer(trimmed);
	if (truncated && DEFAULT_WRITE_APPROVAL_SET.has(truncated)) {
		return { server: truncated, tool: explicitTool ?? "" };
	}
	if (meta?.requiresWriteApproval === true) {
		const first = candidates[0];
		return { server: first?.canonicalServer ?? trimmed.slice(5), tool: explicitTool || first?.tool || "" };
	}
	return undefined;
}

/** PM-192 Focus-Steal Guard: hard-blocks foreground focus-stealing params/tools even under `fullAccess`. */
export function evaluateDesktopFocusStealPolicy(
	toolName: string,
	input: Record<string, unknown> | undefined,
	meta?: McpToolPolicyMeta,
): DesktopFocusStealDecision | undefined {
	const trimmed = toolName.trim();
	if (!trimmed.toLowerCase().startsWith("mcp__")) return undefined;
	const hit = resolveDesktopGuardTarget(trimmed, meta);
	if (!hit) return undefined;
	if (hasFocusStealInputParam(input)) {
		return {
			block: true,
			kind: "focus-param",
			...hit,
			reason:
				"已拦截前台抢焦点参数（PM-192 后台零干扰护栏）：禁止使用 headed/activate/focus 抢占用户当前窗口。请改用默认无头后台操作（基于 snapshot ref 或 mouse_click + window_id + window_xy）。如确实必须切换前台窗口，请先向用户说明原因并等待明确指示。",
		};
	}
	if (FOCUS_STEAL_TOOL_VERBS.has(normalizeBareToolVerb(hit.tool))) {
		return {
			block: true,
			kind: "focus-tool",
			...hit,
			reason:
				"已拦截窗口激活工具（PM-192 护栏）：请直接传 window_id 在后台读取或操作目标窗口，不要把目标应用切到前台打断用户。",
		};
	}
	return undefined;
}
