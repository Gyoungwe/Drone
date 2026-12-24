import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	canonicalMcpServerName,
	evaluateMcpToolPolicy,
	isWriteApprovalMcpServerConfig,
	type McpToolAnnotations,
	type McpToolPolicyDecision,
	type McpToolPolicyMeta,
	parseMcpToolNameCandidates,
} from "@gyoungwe/drone-contracts/permissions";

function readWriteApprovalServersFromFile(filePath: string): string[] {
	try {
		const rawText = readFileSync(filePath, "utf8").replace(/^\uFEFF/u, "");
		const parsed = JSON.parse(rawText) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
		const doc = parsed as Record<string, unknown>;
		const map = doc.mcpServers ?? doc["mcp-servers"] ?? doc.servers;
		if (!map || typeof map !== "object" || Array.isArray(map)) return [];
		const out: string[] = [];
		for (const [name, raw] of Object.entries(map as Record<string, unknown>)) {
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
			if (isWriteApprovalMcpServerConfig(raw as Record<string, unknown>)) {
				out.push(canonicalMcpServerName(name));
			}
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * Reads write-approval server names from user/project `mcp.json` (metadata/command only, never env/headers),
 * including servers with `requiresWriteApproval: true` or commands/args invoking `agent-desktop`.
 */
export function loadWriteApprovalMcpServers(
	agentDir: string,
	cwd?: string,
	projectRoot?: string | null,
): Set<string> {
	const paths = [join(agentDir, "mcp.json")];
	const resolvedAgent = resolve(agentDir);
	const seenDirs = new Set<string>([resolvedAgent]);
	for (const dir of [projectRoot, cwd]) {
		if (!dir) continue;
		const resolvedDir = resolve(dir);
		if (seenDirs.has(resolvedDir)) continue;
		seenDirs.add(resolvedDir);
		paths.push(join(resolvedDir, ".pi", "mcp.json"));
	}
	const servers = new Set<string>();
	for (const filePath of paths) {
		for (const name of readWriteApprovalServersFromFile(filePath)) {
			servers.add(name);
		}
	}
	return servers;
}

/** Extracts MCP tool annotations and exact server namespace from `pi.getAllTools()` when available. */
export function lookupPiMcpToolMeta(
	pi: Pick<ExtensionAPI, "getAllTools"> | undefined,
	toolName: string,
): Pick<McpToolPolicyMeta, "annotations" | "serverName"> | undefined {
	if (!pi || typeof pi.getAllTools !== "function") return undefined;
	try {
		const tools = pi.getAllTools();
		const normalized = toolName.trim().toLowerCase();
		const match =
			tools.find((tool) => tool.name === toolName) ??
			tools.find((tool) => tool.name.trim().toLowerCase() === normalized);
		if (!match) return undefined;
		const ns = match.namespace;
		const serverName =
			ns?.aliases?.[0]?.trim() ||
			(typeof ns?.name === "string" && ns.name.toLowerCase().startsWith("mcp__")
				? ns.name.slice(5).trim()
				: undefined);
		if (!match.annotations && !serverName) return undefined;
		return {
			...(match.annotations ? { annotations: match.annotations } : {}),
			...(serverName ? { serverName } : {}),
		};
	} catch {
		return undefined;
	}
}

/** Extracts MCP tool annotations from `pi.getAllTools()` when available. */
export function lookupPiToolAnnotations(
	pi: Pick<ExtensionAPI, "getAllTools"> | undefined,
	toolName: string,
): McpToolAnnotations | undefined {
	return lookupPiMcpToolMeta(pi, toolName)?.annotations;
}

/** Merges explicit/runtime MCP tool metadata with `mcp.json` `requiresWriteApproval` & `agent-desktop` command checks. */
export function resolveEffectiveMcpToolMeta(
	toolName: string,
	agentDir: string,
	cwd: string | undefined,
	baseMeta?: McpToolPolicyMeta,
	projectRoot?: string | null,
): McpToolPolicyMeta | undefined {
	const candidates = parseMcpToolNameCandidates(toolName);
	if (candidates.length === 0) return baseMeta;
	const configured = loadWriteApprovalMcpServers(agentDir, cwd, projectRoot);
	const explicitCanon = baseMeta?.serverName ? canonicalMcpServerName(baseMeta.serverName) : undefined;
	const matchedCandidates = candidates.filter((c) => configured.has(c.canonicalServer));
	const requiresWriteApproval =
		baseMeta?.requiresWriteApproval === true ||
		(explicitCanon !== undefined && configured.has(explicitCanon)) ||
		matchedCandidates.length > 0;
	const serverName =
		baseMeta?.serverName ?? (matchedCandidates.length === 1 ? matchedCandidates[0]?.server : undefined);
	if (!requiresWriteApproval && !baseMeta?.annotations && !serverName) return undefined;
	return {
		...(baseMeta?.annotations ? { annotations: baseMeta.annotations } : {}),
		...(serverName ? { serverName } : {}),
		...(requiresWriteApproval ? { requiresWriteApproval: true } : {}),
	};
}

/** Evaluates fail-closed MCP policy for a tool call using runtime metadata and `mcp.json` flags. */
export function evaluateMcpPermissionPolicy(
	toolName: string,
	agentDir: string,
	cwd: string | undefined,
	baseMeta?: McpToolPolicyMeta,
	projectRoot?: string | null,
): McpToolPolicyDecision | undefined {
	const effective = resolveEffectiveMcpToolMeta(toolName, agentDir, cwd, baseMeta, projectRoot);
	return evaluateMcpToolPolicy(toolName, effective);
}
