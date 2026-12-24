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
	/** Exact MCP server name (e.g. from Pi `ToolInfo.namespace`), resolving multi-`__` ambiguity. */
	readonly serverName?: string;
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

/** Matches `agent-desktop` / `agent_desktop` binary, package, or path token in MCP stdio configs. */
const AGENT_DESKTOP_TOKEN_RE = /(?:^|[/\\:@=\s"'])agent[-_]desktop(?:\.(?:exe|cmd|bat))?(?:[@#:\s"']|$)/iu;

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
	return {
		action: "ask",
		sessionOnly: true,
		server: parsed.canonicalServer,
		tool: parsed.tool,
		reason: `MCP server "${parsed.canonicalServer}" requires write approval for non-read-only or unannotated tool "${parsed.tool}" (session-only approval).`,
	};
}

function resolveCandidateForServer(
	candidates: readonly ParsedMcpToolName[],
	explicitServer: string,
): ParsedMcpToolName {
	const canon = canonicalMcpServerName(explicitServer);
	const exact = candidates.find((c) => c.canonicalServer === canon);
	if (exact) return exact;
	const last = candidates.at(-1) ?? candidates[0];
	return { server: explicitServer, canonicalServer: canon, tool: last?.tool ?? "" };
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
	const candidates = parseMcpToolNameCandidates(toolName);
	if (candidates.length === 0) return undefined;
	const isDestructive = meta?.annotations?.destructiveHint === true;
	const explicitServer = meta?.serverName?.trim();
	const scoped = explicitServer ? [resolveCandidateForServer(candidates, explicitServer)] : candidates;

	let allowDecision: McpToolPolicyDecision | undefined;
	for (const parsed of scoped) {
		const requiresApproval =
			meta?.requiresWriteApproval === true ||
			isWriteApprovalMcpServer(parsed.server, extraWriteApprovalServers);
		if (!requiresApproval && !isDestructive) continue;
		const decision = gradeCandidate(toolName, parsed, meta?.annotations);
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
