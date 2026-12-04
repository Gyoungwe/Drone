import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, getAgentDir } from "../session-engine/sdk";

export type VaultWritePolicy = "managed-block-only" | "read-only" | "deny-write";

export interface McpServerPolicy {
	readonly serverName: string;
	readonly blockedTools: readonly string[];
	readonly vaultWritePolicy?: VaultWritePolicy;
}

export interface McpPolicyExtensionOptions {
	readonly agentDir?: string;
}

const VALID_VAULT_POLICIES = new Set<string>(["managed-block-only", "read-only", "deny-write"]);
const WRITE_TOOL_RE =
	/(?:^|_)(?:write|edit|update|patch|append|prepend|create|replace|insert|set|put|post|delete|remove|move|rename|overwrite|truncate)(?:_|$)/iu;
const DESTRUCTIVE_TOOL_RE = /(?:^|_)(?:delete|remove|move|rename|overwrite|truncate)(?:_|$)/iu;
const MANAGED_BLOCK_RE = /<!--\s*(?:drone:)?managed\b/iu;
const WRITE_PAYLOAD_KEYS = [
	"content",
	"text",
	"body",
	"replacement",
	"patch",
	"newText",
	"new_text",
	"newContent",
	"new_content",
	"value",
	"markdown",
	"target",
	"heading",
	"section",
] as const;

export function mcpNamespaceKey(serverName: string): string {
	return serverName.replace(/[^A-Za-z0-9_]/gu, "_");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readServerMap(filePath: string): Record<string, unknown> {
	if (!existsSync(filePath)) return {};
	try {
		const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/u, "");
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed)) return {};
		const servers = parsed.mcpServers ?? parsed["mcp-servers"];
		return isRecord(servers) ? servers : {};
	} catch {
		return {};
	}
}

function stringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function extractPolicy(serverName: string, raw: Record<string, unknown>): McpServerPolicy | undefined {
	const blockedTools = [...new Set([...stringList(raw.blockedTools), ...stringList(raw.excludeTools)])];
	const vaultWritePolicy =
		typeof raw.vaultWritePolicy === "string" && VALID_VAULT_POLICIES.has(raw.vaultWritePolicy)
			? (raw.vaultWritePolicy as VaultWritePolicy)
			: undefined;
	if (blockedTools.length === 0 && !vaultWritePolicy) return undefined;
	return { serverName, blockedTools, ...(vaultWritePolicy ? { vaultWritePolicy } : {}) };
}

function isOverrideStub(raw: Record<string, unknown>): boolean {
	return raw.command === undefined && raw.url === undefined && raw.type === undefined;
}

/**
 * Load per-server `blockedTools` / `excludeTools` and `vaultWritePolicy` rules from Pi's
 * `<agentDir>/mcp.json` and (when trusted) `<cwd>/.pi/mcp.json`.
 */
export function loadMcpPolicies(options: {
	agentDir: string;
	cwd: string;
	projectTrusted: boolean;
}): Map<string, McpServerPolicy> {
	const policies = new Map<string, McpServerPolicy>();
	const applyFile = (filePath: string, scope: "global" | "project") => {
		for (const [name, value] of Object.entries(readServerMap(filePath))) {
			if (!isRecord(value)) continue;
			const key = mcpNamespaceKey(name);
			const next = extractPolicy(name, value);
			if (scope === "project" && isOverrideStub(value) && !next) continue;
			if (next) policies.set(key, next);
			else policies.delete(key);
		}
	};
	applyFile(join(options.agentDir, "mcp.json"), "global");
	if (options.projectTrusted) applyFile(join(options.cwd, ".pi", "mcp.json"), "project");
	return policies;
}

function matchesPattern(toolName: string, pattern: string): boolean {
	const sanitized = pattern.replace(/[^A-Za-z0-9_*]/gu, "_");
	const test = (candidate: string) => {
		if (!candidate.includes("*")) return toolName === candidate;
		const regex = new RegExp(
			`^${candidate
				.split("*")
				.map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
				.join(".*")}$`,
			"u",
		);
		return regex.test(toolName);
	};
	return test(pattern) || (sanitized !== pattern && test(sanitized));
}

function hasManagedBlockMarker(input: Record<string, unknown> | undefined): boolean {
	if (!input) return false;
	if (input.managedBlock === true || input.managed_block === true) return true;
	for (const key of WRITE_PAYLOAD_KEYS) {
		const value = input[key];
		if (typeof value === "string" && MANAGED_BLOCK_RE.test(value)) return true;
	}
	return false;
}

function resolvePolicyTarget(
	toolName: string,
	policies: ReadonlyMap<string, McpServerPolicy>,
): { policy: McpServerPolicy; serverTool: string } | undefined {
	if (!toolName.startsWith("mcp__")) return undefined;
	let matchedKey = "";
	for (const key of policies.keys()) {
		const prefix = `mcp__${key}__`;
		if (toolName.startsWith(prefix) && key.length > matchedKey.length) matchedKey = key;
	}
	if (!matchedKey) return undefined;
	const policy = policies.get(matchedKey);
	if (!policy) return undefined;
	return { policy, serverTool: toolName.slice(`mcp__${matchedKey}__`.length) };
}

/** Evaluate `blockedTools` and `vaultWritePolicy` for one `mcp__<server>__<tool>` invocation. */
export function evaluateMcpPolicy(
	toolName: string,
	input: Record<string, unknown> | undefined,
	policies: ReadonlyMap<string, McpServerPolicy>,
): string | undefined {
	const target = resolvePolicyTarget(toolName, policies);
	if (!target) return undefined;
	const { policy, serverTool } = target;
	if (policy.blockedTools.some((pattern) => matchesPattern(serverTool, pattern))) {
		return `MCP tool "${policy.serverName}/${serverTool}" is blocked by mcp.json blockedTools policy.`;
	}
	if (!policy.vaultWritePolicy || !WRITE_TOOL_RE.test(serverTool)) return undefined;
	if (policy.vaultWritePolicy === "read-only" || policy.vaultWritePolicy === "deny-write") {
		return `MCP tool "${policy.serverName}/${serverTool}" is blocked by vaultWritePolicy="${policy.vaultWritePolicy}".`;
	}
	if (DESTRUCTIVE_TOOL_RE.test(serverTool)) {
		return `MCP tool "${policy.serverName}/${serverTool}" is blocked by vaultWritePolicy="managed-block-only": destructive vault operations are not allowed.`;
	}
	if (!hasManagedBlockMarker(input)) {
		return `MCP tool "${policy.serverName}/${serverTool}" is blocked by vaultWritePolicy="managed-block-only": writes must target a managed block (<!-- drone:managed ... -->).`;
	}
	return undefined;
}

/**
 * Pure inline extension enforcing Drone-specific MCP policies (`blockedTools` / `excludeTools`
 * and `vaultWritePolicy`) on top of Pi 1.7's native MCP tool pipeline.
 */
export function createMcpPolicyExtension(options: McpPolicyExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		let policies = new Map<string, McpServerPolicy>();
		const refresh = (cwd: string, projectTrusted: boolean) => {
			policies = loadMcpPolicies({
				agentDir: options.agentDir ?? getAgentDir(),
				cwd,
				projectTrusted,
			});
		};
		pi.on("session_start", (_event, ctx) => {
			refresh(ctx.cwd, ctx.isProjectTrusted());
		});
		pi.on("before_agent_start", () => {
			if (policies.size === 0) return;
			const active = pi.getActiveTools();
			const filtered = active.filter((name) => {
				const target = resolvePolicyTarget(name, policies);
				if (!target) return true;
				return !target.policy.blockedTools.some((pattern) => matchesPattern(target.serverTool, pattern));
			});
			if (filtered.length !== active.length) pi.setActiveTools(filtered);
		});
		pi.on("tool_call", (event) => {
			const input = isRecord(event.input) ? event.input : undefined;
			const reason = evaluateMcpPolicy(event.toolName, input, policies);
			return reason ? { block: true, reason } : undefined;
		});
	};
}
