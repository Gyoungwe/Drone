/** Native Pi event channel for host/session-scoped tool & skill turn gate policy. */
export const TURN_GATE_POLICY_CHANNEL = "drone:harness/turn-gate-policy/v1";

/** Per-session or per-turn fail-closed tool & skill gate policy. */
export interface TurnGatePolicy {
	/** Explicit tool allowlist; when defined (even empty), only listed tools may remain active or run. */
	readonly allowedTools?: readonly string[];
	/** Explicit tool denylist (deny-wins over `allowedTools`; supports `mcp__<server>` prefix disables). */
	readonly disabledTools?: readonly string[];
	/** Explicit skill allowlist; when defined (even empty), only listed skills may be disclosed or loaded. */
	readonly allowedSkills?: readonly string[];
	/** Explicit skill denylist (deny-wins over `allowedSkills`). */
	readonly disabledSkills?: readonly string[];
	/** When `false`, all skills are disabled and skill discovery/load tools are removed from active tools. */
	readonly skillsEnabled?: boolean;
}

export interface TurnGatePolicyRequest {
	readonly v: 1;
	readonly sessionId: string;
	policy?: TurnGatePolicy;
}

const PROTOTYPE_POLLUTION_KEYS: ReadonlySet<string> = new Set([
	"__proto__",
	"constructor",
	"prototype",
	"__definegetter__",
	"__definesetter__",
	"__lookupgetter__",
	"__lookupsetter__",
]);

const MCP_TOOL_PREFIX_RE = /^mcp__([^_].*?)__(.+)$/u;
const MCP_SERVER_PREFIX_RE = /^mcp__([^_].+)$/u;

function stripPiPrefix(lower: string): string {
	return lower.startsWith("pi_") && lower.length > 3 ? lower.slice(3) : lower;
}

/** Returns true if a key is a prototype-chain property that must always be rejected fail-closed. */
export function isForbiddenPrototypeKey(raw: string): boolean {
	const normalized = raw.trim().toLowerCase();
	return PROTOTYPE_POLLUTION_KEYS.has(normalized) || PROTOTYPE_POLLUTION_KEYS.has(stripPiPrefix(normalized));
}

/** Normalizes a tool or skill identifier (trim + lowercase) and rejects empty or prototype-chain keys. */
export function normalizeGateName(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const normalized = raw.trim().toLowerCase();
	if (!normalized || PROTOTYPE_POLLUTION_KEYS.has(normalized)) return undefined;
	if (PROTOTYPE_POLLUTION_KEYS.has(stripPiPrefix(normalized))) return undefined;
	return normalized;
}

function canonicalMcpSegment(value: string): string {
	return value.trim().toLowerCase().replaceAll(/[-_]+/gu, "_");
}

function parseMcpIdentifier(lowerNoPi: string): { server: string; tool?: string } | undefined {
	const toolMatch = lowerNoPi.match(MCP_TOOL_PREFIX_RE);
	if (toolMatch?.[1] && toolMatch[2]) {
		return { server: canonicalMcpSegment(toolMatch[1]), tool: toolMatch[2] };
	}
	const serverOnly = lowerNoPi.match(MCP_SERVER_PREFIX_RE);
	if (serverOnly?.[1] && !lowerNoPi.includes("__", 5)) {
		return { server: canonicalMcpSegment(serverOnly[1]) };
	}
	return undefined;
}

function normalizedSet(values: readonly string[] | undefined): ReadonlySet<string> | undefined {
	if (values === undefined) return undefined;
	const set = new Set<string>();
	for (const raw of values) {
		const norm = normalizeGateName(raw);
		if (norm) set.add(stripPiPrefix(norm));
	}
	return set;
}

function matchesEntryOrMcpServer(name: string, set: ReadonlySet<string>): boolean {
	const base = stripPiPrefix(name);
	if (set.has(base)) return true;
	const parsed = parseMcpIdentifier(base);
	if (!parsed) return false;
	if (parsed.tool) {
		const canonTool = `mcp__${parsed.server}__${parsed.tool}`;
		if (set.has(canonTool) || set.has(`mcp__${parsed.server}`)) return true;
		for (const item of set) {
			const itemParsed = parseMcpIdentifier(item);
			if (!itemParsed || itemParsed.server !== parsed.server) continue;
			if (!itemParsed.tool || itemParsed.tool === parsed.tool) return true;
		}
		return false;
	}
	if (set.has(`mcp__${parsed.server}`) || set.has(parsed.server)) return true;
	for (const item of set) {
		const itemParsed = parseMcpIdentifier(item);
		if (itemParsed && !itemParsed.tool && itemParsed.server === parsed.server) return true;
		if (!item.startsWith("mcp__") && canonicalMcpSegment(item) === parsed.server) return true;
	}
	return false;
}

/** Returns true iff `policy` imposes any tool or skill restriction. */
export function hasActiveTurnGatePolicy(policy?: TurnGatePolicy): boolean {
	if (!policy) return false;
	return (
		policy.allowedTools !== undefined ||
		(policy.disabledTools !== undefined && policy.disabledTools.length > 0) ||
		policy.allowedSkills !== undefined ||
		(policy.disabledSkills !== undefined && policy.disabledSkills.length > 0) ||
		policy.skillsEnabled === false
	);
}

/** Fail-closed check whether a tool (or `mcp__<server>` namespace) is permitted by `policy`. */
export function isToolAllowedByPolicy(toolName: string, policy?: TurnGatePolicy): boolean {
	const normalized = normalizeGateName(toolName);
	if (!normalized) return false;
	if (!policy) return true;
	const disabled = normalizedSet(policy.disabledTools);
	if (disabled && matchesEntryOrMcpServer(normalized, disabled)) return false;
	const allowed = normalizedSet(policy.allowedTools);
	if (allowed !== undefined) return matchesEntryOrMcpServer(normalized, allowed);
	return true;
}

/**
 * Fail-closed check whether an MCP server (by bare name or `mcp__<server>`) may be disclosed or
 * lazily awakened under `policy`. Allows a server when `allowedTools` permits at least one of its
 * non-disabled sub-tools, while always rejecting disabled servers (including hyphen/underscore aliases).
 */
export function isMcpServerAllowedByPolicy(serverName: string, policy?: TurnGatePolicy): boolean {
	const normalized = normalizeGateName(serverName);
	if (!normalized) return false;
	const base = stripPiPrefix(normalized);
	const rawServer = base.startsWith("mcp__") ? base.slice(5) : base;
	if (!rawServer || rawServer.includes("__") || isForbiddenPrototypeKey(rawServer)) return false;
	if (!policy) return true;
	const canon = canonicalMcpSegment(rawServer);
	const disabled = normalizedSet(policy.disabledTools);
	if (disabled && matchesEntryOrMcpServer(`mcp__${canon}`, disabled)) return false;
	const allowed = normalizedSet(policy.allowedTools);
	if (allowed === undefined) return true;
	if (matchesEntryOrMcpServer(`mcp__${canon}`, allowed)) return true;
	for (const item of allowed) {
		const parsed = parseMcpIdentifier(item);
		if (parsed?.tool && parsed.server === canon && isToolAllowedByPolicy(item, policy)) return true;
	}
	return false;
}

/**
 * Checks whether a `tool_search` query targets a disabled/disallowed tool or MCP namespace.
 * Handles `select:` lists, `mcp__<server>` prefixes, ACP `pi_` aliases, bare disabled server names,
 * and prototype keys without falsely blocking legitimate keyword searches under `allowedTools`.
 */
export function isToolSearchQueryBlocked(query: string, policy?: TurnGatePolicy): boolean {
	const trimmed = query.trim();
	if (!trimmed) return false;
	if (/^select:/iu.test(trimmed)) {
		const targets = trimmed
			.slice(7)
			.split(/[\s,]+/u)
			.map((t) => t.trim())
			.filter(Boolean);
		if (!targets.length) return false;
		const denyOnly = policy?.disabledTools ? { disabledTools: policy.disabledTools } : undefined;
		for (const target of targets) {
			if (isForbiddenPrototypeKey(target)) return true;
			if (!policy) continue;
			const parsed = parseMcpIdentifier(stripPiPrefix(target.toLowerCase()));
			if (parsed && !parsed.tool) {
				if (!isMcpServerAllowedByPolicy(target, policy)) return true;
			} else if (!isToolAllowedByPolicy(target, policy)) {
				return true;
			} else if (denyOnly && !isMcpServerAllowedByPolicy(target, denyOnly)) {
				return true;
			}
		}
		return false;
	}
	const tokens = trimmed.split(/\s+/u);
	const head = tokens[0] ?? "";
	if (isForbiddenPrototypeKey(trimmed) || isForbiddenPrototypeKey(head)) return true;
	if (!policy) return false;
	const strippedHead = stripPiPrefix(head.toLowerCase());
	if (strippedHead.startsWith("mcp__")) {
		const parsed = parseMcpIdentifier(strippedHead);
		return parsed?.tool ? !isToolAllowedByPolicy(head, policy) : !isMcpServerAllowedByPolicy(head, policy);
	}
	if (!policy.disabledTools?.length) return false;
	const denyOnly: TurnGatePolicy = { disabledTools: policy.disabledTools };
	if (tokens.length === 1 && !isToolAllowedByPolicy(trimmed, denyOnly)) return true;
	return !isMcpServerAllowedByPolicy(head, denyOnly);
}
