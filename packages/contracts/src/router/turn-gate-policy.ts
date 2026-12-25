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

/** Returns true if a key is a prototype-chain property that must always be rejected fail-closed. */
export function isForbiddenPrototypeKey(raw: string): boolean {
	return PROTOTYPE_POLLUTION_KEYS.has(raw.trim().toLowerCase());
}

/** Normalizes a tool or skill identifier (trim + lowercase) and rejects empty or prototype-chain keys. */
export function normalizeGateName(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const normalized = raw.trim().toLowerCase();
	if (!normalized || PROTOTYPE_POLLUTION_KEYS.has(normalized)) return undefined;
	return normalized;
}

function canonicalMcpSegment(value: string): string {
	return value.trim().toLowerCase().replaceAll(/[-_]+/gu, "_");
}

function normalizedSet(values: readonly string[] | undefined): ReadonlySet<string> | undefined {
	if (values === undefined) return undefined;
	const set = new Set<string>();
	for (const raw of values) {
		const norm = normalizeGateName(raw);
		if (norm) set.add(norm);
	}
	return set;
}

function matchesEntryOrMcpServer(name: string, set: ReadonlySet<string>): boolean {
	if (set.has(name)) return true;
	const toolMatch = name.match(MCP_TOOL_PREFIX_RE);
	if (toolMatch?.[1]) {
		const server = canonicalMcpSegment(toolMatch[1]);
		if (set.has(`mcp__${server}`) || set.has(`mcp__${toolMatch[1]}`)) return true;
		for (const item of set) {
			const serverMatch = item.match(MCP_SERVER_PREFIX_RE);
			if (serverMatch?.[1] && !item.includes("__", 5) && canonicalMcpSegment(serverMatch[1]) === server) {
				return true;
			}
		}
		return false;
	}
	const serverOnly = name.match(MCP_SERVER_PREFIX_RE);
	if (serverOnly?.[1]) {
		const server = canonicalMcpSegment(serverOnly[1]);
		if (set.has(`mcp__${server}`) || set.has(server)) return true;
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
