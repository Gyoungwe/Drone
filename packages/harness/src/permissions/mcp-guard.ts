import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	canonicalMcpServerName,
	type DesktopFocusStealDecision,
	evaluateDesktopFocusStealPolicy,
	evaluateMcpToolPolicy,
	isWriteApprovalMcpServerConfig,
	type McpToolAnnotations,
	type McpToolPolicyDecision,
	type McpToolPolicyMeta,
	matchTruncatedWriteApprovalServer,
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

function readDynamicWriteApprovalServers(
	pi: Partial<Pick<ExtensionAPI, "getMcpServers">> | undefined,
): Set<string> {
	const out = new Set<string>();
	if (!pi || typeof pi.getMcpServers !== "function") return out;
	try {
		for (const entry of pi.getMcpServers()) {
			const cfg = entry?.config as unknown as Record<string, unknown> | undefined;
			if (entry?.name && cfg && typeof cfg === "object" && isWriteApprovalMcpServerConfig(cfg)) {
				out.add(canonicalMcpServerName(entry.name));
			}
		}
	} catch {
		// Ignore dynamic server inspection errors; static/disk checks still apply.
	}
	return out;
}

/** Extracts MCP tool annotations, exact server namespace, untruncated tool label, and dynamic server risk from Pi. */
export function lookupPiMcpToolMeta(
	pi: Partial<Pick<ExtensionAPI, "getAllTools" | "getMcpServers">> | undefined,
	toolName: string,
): McpToolPolicyMeta | undefined {
	let annotations: McpToolAnnotations | undefined;
	let serverName: string | undefined;
	let toolNameSegment: string | undefined;
	if (pi && typeof pi.getAllTools === "function") {
		try {
			const tools = pi.getAllTools();
			const normalized = toolName.trim().toLowerCase();
			const match =
				tools.find((tool) => tool.name === toolName) ??
				tools.find((tool) => tool.name.trim().toLowerCase() === normalized);
			annotations = match?.annotations;
			const ns = match?.namespace;
			serverName =
				ns?.aliases?.[0]?.trim() ||
				(typeof ns?.name === "string" && ns.name.toLowerCase().startsWith("mcp__")
					? ns.name.slice(5).trim()
					: undefined);
			const rawLabel = (match as { label?: unknown } | undefined)?.label;
			if (serverName && typeof rawLabel === "string" && rawLabel.startsWith(`${serverName}/`)) {
				const seg = rawLabel.slice(serverName.length + 1).trim();
				if (seg) toolNameSegment = seg;
			}
		} catch {
			// Ignore runtime tool lookup failures; fail-closed policy handles missing annotations.
		}
	}
	const dynamicServers = readDynamicWriteApprovalServers(pi);
	const candidates = parseMcpToolNameCandidates(toolName);
	const explicitCanon = serverName ? canonicalMcpServerName(serverName) : undefined;
	const requiresWriteApproval =
		(explicitCanon !== undefined && dynamicServers.has(explicitCanon)) ||
		candidates.some((c) => dynamicServers.has(c.canonicalServer)) ||
		matchTruncatedWriteApprovalServer(toolName, dynamicServers) !== undefined;
	if (!annotations && !serverName && !toolNameSegment && !requiresWriteApproval) return undefined;
	return {
		...(annotations ? { annotations } : {}),
		...(serverName ? { serverName } : {}),
		...(toolNameSegment ? { toolNameSegment } : {}),
		...(requiresWriteApproval ? { requiresWriteApproval: true } : {}),
	};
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
	if (!toolName.trim().toLowerCase().startsWith("mcp__")) return baseMeta;
	const candidates = parseMcpToolNameCandidates(toolName);
	const configured = loadWriteApprovalMcpServers(agentDir, cwd, projectRoot);
	const explicitCanon = baseMeta?.serverName ? canonicalMcpServerName(baseMeta.serverName) : undefined;
	const matchedCandidates = candidates.filter((c) => configured.has(c.canonicalServer));
	const truncatedMatch = matchTruncatedWriteApprovalServer(toolName, configured);
	const requiresWriteApproval =
		baseMeta?.requiresWriteApproval === true ||
		(explicitCanon !== undefined && configured.has(explicitCanon)) ||
		matchedCandidates.length > 0 ||
		truncatedMatch !== undefined;
	const serverName =
		baseMeta?.serverName ??
		(matchedCandidates.length === 1 ? matchedCandidates[0]?.server : undefined) ??
		truncatedMatch;
	if (!requiresWriteApproval && !baseMeta?.annotations && !serverName && !baseMeta?.toolNameSegment) {
		return undefined;
	}
	return {
		...(baseMeta?.annotations ? { annotations: baseMeta.annotations } : {}),
		...(serverName ? { serverName } : {}),
		...(baseMeta?.toolNameSegment ? { toolNameSegment: baseMeta.toolNameSegment } : {}),
		...(requiresWriteApproval ? { requiresWriteApproval: true } : {}),
	};
}

/** Evaluates fail-closed MCP policy for a tool call using runtime metadata, `mcp.json` flags, and input args. */
export function evaluateMcpPermissionPolicy(
	toolName: string,
	agentDir: string,
	cwd: string | undefined,
	baseMeta?: McpToolPolicyMeta,
	projectRoot?: string | null,
	input?: Record<string, unknown>,
): McpToolPolicyDecision | undefined {
	const effective = resolveEffectiveMcpToolMeta(toolName, agentDir, cwd, baseMeta, projectRoot);
	return evaluateMcpToolPolicy(toolName, effective, undefined, input);
}

/** Evaluates PM-192 Focus-Steal Guard with effective disk+runtime MCP metadata. */
export function evaluateEffectiveDesktopFocusGuard(
	toolName: string,
	input: Record<string, unknown>,
	agentDir: string,
	cwd: string | undefined,
	baseMeta?: McpToolPolicyMeta,
	projectRoot?: string | null,
): DesktopFocusStealDecision | undefined {
	const effective = resolveEffectiveMcpToolMeta(toolName, agentDir, cwd, baseMeta, projectRoot);
	return evaluateDesktopFocusStealPolicy(toolName, input, effective);
}
