import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	canonicalMcpServerName,
	evaluateMcpToolPolicy,
	type McpToolAnnotations,
	type McpToolPolicyDecision,
	type McpToolPolicyMeta,
	parseMcpToolName,
} from "@gyoungwe/drone-contracts/permissions";

function readWriteApprovalServersFromFile(filePath: string): string[] {
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
		const map = (parsed as Record<string, unknown>).mcpServers ?? (parsed as Record<string, unknown>).servers;
		if (!map || typeof map !== "object" || Array.isArray(map)) return [];
		const out: string[] = [];
		for (const [name, raw] of Object.entries(map as Record<string, unknown>)) {
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
			if ((raw as Record<string, unknown>).requiresWriteApproval === true) {
				out.push(canonicalMcpServerName(name));
			}
		}
		return out;
	} catch {
		return [];
	}
}

/** Reads `requiresWriteApproval: true` server names from user/project `mcp.json` (metadata only, never env/headers). */
export function loadWriteApprovalMcpServers(agentDir: string, cwd?: string): Set<string> {
	const servers = new Set<string>(readWriteApprovalServersFromFile(join(agentDir, "mcp.json")));
	if (cwd && resolve(cwd) !== resolve(agentDir)) {
		for (const name of readWriteApprovalServersFromFile(join(cwd, ".pi", "mcp.json"))) {
			servers.add(name);
		}
	}
	return servers;
}

/** Extracts MCP tool annotations from `pi.getAllTools()` when available. */
export function lookupPiToolAnnotations(
	pi: Pick<ExtensionAPI, "getAllTools"> | undefined,
	toolName: string,
): McpToolAnnotations | undefined {
	if (!pi || typeof pi.getAllTools !== "function") return undefined;
	try {
		const match = pi.getAllTools().find((tool) => tool.name === toolName);
		return match?.annotations;
	} catch {
		return undefined;
	}
}

/** Merges explicit/runtime MCP tool metadata with `mcp.json` `requiresWriteApproval` flags. */
export function resolveEffectiveMcpToolMeta(
	toolName: string,
	agentDir: string,
	cwd: string | undefined,
	baseMeta?: McpToolPolicyMeta,
): McpToolPolicyMeta | undefined {
	const parsed = parseMcpToolName(toolName);
	if (!parsed) return baseMeta;
	const configured = loadWriteApprovalMcpServers(agentDir, cwd);
	const requiresWriteApproval =
		baseMeta?.requiresWriteApproval === true || configured.has(parsed.canonicalServer);
	if (!requiresWriteApproval && !baseMeta?.annotations) return undefined;
	return {
		...(baseMeta?.annotations ? { annotations: baseMeta.annotations } : {}),
		...(requiresWriteApproval ? { requiresWriteApproval: true } : {}),
	};
}

/** Evaluates fail-closed MCP policy for a tool call using runtime metadata and `mcp.json` flags. */
export function evaluateMcpPermissionPolicy(
	toolName: string,
	agentDir: string,
	cwd: string | undefined,
	baseMeta?: McpToolPolicyMeta,
): McpToolPolicyDecision | undefined {
	const effective = resolveEffectiveMcpToolMeta(toolName, agentDir, cwd, baseMeta);
	return evaluateMcpToolPolicy(toolName, effective);
}
