/**
 * Fail-closed MCP tool permission grading based on MCP tool annotations
 * (`readOnlyHint`, `destructiveHint`) and server-level `requiresWriteApproval`.
 *
 * Prevents high-risk MCP servers (such as `agent-desktop` Computer Use) or any
 * destructive MCP tool from silently bypassing approval under default `"*": "allow"`.
 */

export interface McpToolAnnotations {
	readonly readOnlyHint?: boolean;
	readonly destructiveHint?: boolean;
	readonly idempotentHint?: boolean;
	readonly openWorldHint?: boolean;
}

export interface McpToolPolicyMeta {
	readonly annotations?: McpToolAnnotations;
	readonly requiresWriteApproval?: boolean;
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
export const DEFAULT_WRITE_APPROVAL_MCP_SERVERS: readonly string[] = ["agent-desktop"];

const DEFAULT_WRITE_APPROVAL_SET: ReadonlySet<string> = new Set(DEFAULT_WRITE_APPROVAL_MCP_SERVERS);

/**
 * Strictly read-only MCP tool verbs allowed when `annotations.readOnlyHint` is omitted
 * and `annotations.destructiveHint` is not `true`.
 * Unknown/ambiguous verbs and all interactive/write verbs fail closed to `ask`.
 */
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
	"get_bounds",
	"get_text",
	"get_element",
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

/** Canonicalizes an MCP server name (`agent_desktop` -> `agent-desktop`). */
export function canonicalMcpServerName(server: string): string {
	return server.trim().toLowerCase().replaceAll("_", "-");
}

/** Parses `mcp__<server>__<tool>` into server and tool segments; returns null for non-MCP tools. */
export function parseMcpToolName(toolName: string): ParsedMcpToolName | null {
	const trimmed = toolName.trim();
	if (!trimmed.toLowerCase().startsWith("mcp__")) return null;
	const rest = trimmed.slice(5);
	const sep = rest.indexOf("__");
	if (sep <= 0) return null;
	const server = rest.slice(0, sep).trim();
	const tool = rest.slice(sep + 2).trim();
	if (!server || !tool) return null;
	return {
		server,
		canonicalServer: canonicalMcpServerName(server),
		tool,
	};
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

/**
 * Returns true ONLY when an MCP tool is explicitly read-only:
 * - `destructiveHint === true` ALWAYS returns false.
 * - `readOnlyHint === true` returns true.
 * - `readOnlyHint === false` returns false.
 * - Omitted `readOnlyHint` returns true ONLY for exact known read-only verbs (never unknown/mutating verbs).
 */
export function isExplicitlyReadOnlyMcpTool(toolSegment: string, annotations?: McpToolAnnotations): boolean {
	if (annotations?.destructiveHint === true) return false;
	if (annotations?.readOnlyHint === true) return true;
	if (annotations?.readOnlyHint === false) return false;
	const normalized = toolSegment.trim().toLowerCase().replaceAll("-", "_");
	return READ_ONLY_MCP_TOOL_NAMES.has(normalized);
}

/**
 * Grades an MCP tool call under fail-closed write-approval rules.
 * Returns `undefined` for non-MCP tools or ordinary non-destructive MCP servers without `requiresWriteApproval`.
 */
export function evaluateMcpToolPolicy(
	toolName: string,
	meta?: McpToolPolicyMeta,
	extraWriteApprovalServers?: ReadonlySet<string> | readonly string[],
): McpToolPolicyDecision | undefined {
	const parsed = parseMcpToolName(toolName);
	if (!parsed) return undefined;
	const isDestructive = meta?.annotations?.destructiveHint === true;
	const requiresApproval =
		meta?.requiresWriteApproval === true ||
		isWriteApprovalMcpServer(parsed.server, extraWriteApprovalServers);
	if (!requiresApproval && !isDestructive) return undefined;

	if (isDestructive) {
		return {
			action: "ask",
			sessionOnly: true,
			server: parsed.canonicalServer,
			tool: parsed.tool,
			reason: `MCP tool ${toolName} is marked destructive (destructiveHint=true) and requires session-scoped human approval.`,
		};
	}

	if (isExplicitlyReadOnlyMcpTool(parsed.tool, meta?.annotations)) {
		return {
			action: "allow",
			sessionOnly: false,
			server: parsed.canonicalServer,
			tool: parsed.tool,
			reason: `Read-only MCP tool on ${parsed.canonicalServer}.`,
		};
	}

	return {
		action: "ask",
		sessionOnly: true,
		server: parsed.canonicalServer,
		tool: parsed.tool,
		reason: `MCP server "${parsed.canonicalServer}" requires write approval for non-read-only or unannotated tool "${parsed.tool}" (session-only approval).`,
	};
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
