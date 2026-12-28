import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	canonicalMcpServerName,
	isWriteApprovalMcpServerConfig,
	type McpToolAnnotations,
	type McpToolPolicyMeta,
	matchTruncatedWriteApprovalServer,
	parseMcpToolNameCandidates,
} from "@gyoungwe/drone-contracts/permissions";

export type HostMcpLookupPi = Partial<Pick<ExtensionAPI, "getAllTools" | "getMcpServers">>;

/** Built-in managed high-risk MCP servers that always require write approval regardless of disk mcp.json. */
export const MANAGED_WRITE_APPROVAL_SERVERS: ReadonlySet<string> = new Set(["agent-desktop", "computer-use"]);

function readDynamicWriteApprovalServers(pi: HostMcpLookupPi | undefined): Set<string> {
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

/**
 * Resolves host-side MCP tool metadata from explicit overrides, Pi's `getAllTools()` (annotations,
 * exact namespace `serverName`, and untruncated `label`), and `pi.getMcpServers()` dynamic registrations.
 */
export function resolveHostMcpToolMeta(
	toolName: string,
	pi: HostMcpLookupPi | undefined,
	getExplicit?: (toolName: string) => McpToolPolicyMeta | undefined,
): McpToolPolicyMeta | undefined {
	const explicit = getExplicit?.(toolName);
	let piAnnotations: McpToolAnnotations | undefined;
	let piServerName: string | undefined;
	let piToolNameSegment: string | undefined;
	if (pi && typeof pi.getAllTools === "function") {
		try {
			const tools = pi.getAllTools();
			const normalized = toolName.trim().toLowerCase();
			const match =
				tools.find((tool) => tool.name === toolName) ??
				tools.find((tool) => tool.name.trim().toLowerCase() === normalized);
			piAnnotations = match?.annotations;
			const ns = match?.namespace;
			piServerName =
				ns?.aliases?.[0]?.trim() ||
				(typeof ns?.name === "string" && ns.name.toLowerCase().startsWith("mcp__")
					? ns.name.slice(5).trim()
					: undefined);
			const rawLabel = (match as { label?: unknown } | undefined)?.label;
			if (piServerName && typeof rawLabel === "string" && rawLabel.startsWith(`${piServerName}/`)) {
				const seg = rawLabel.slice(piServerName.length + 1).trim();
				if (seg) piToolNameSegment = seg;
			}
		} catch {
			// Ignore runtime tool lookup failures; fail-closed policy handles missing annotations.
		}
	}
	const annotations = explicit?.annotations ?? piAnnotations;
	const serverName = explicit?.serverName ?? piServerName;
	const toolNameSegment = explicit?.toolNameSegment ?? piToolNameSegment;
	const dynamicServers = readDynamicWriteApprovalServers(pi);
	const candidates = parseMcpToolNameCandidates(toolName);
	const serverCanon = serverName ? canonicalMcpServerName(serverName) : undefined;
	const managedMatch =
		(serverCanon !== undefined && MANAGED_WRITE_APPROVAL_SERVERS.has(serverCanon)) ||
		candidates.some((c) => MANAGED_WRITE_APPROVAL_SERVERS.has(c.canonicalServer)) ||
		matchTruncatedWriteApprovalServer(toolName, MANAGED_WRITE_APPROVAL_SERVERS) !== undefined;
	const dynamicMatch =
		(serverCanon !== undefined && dynamicServers.has(serverCanon)) ||
		candidates.some((c) => dynamicServers.has(c.canonicalServer)) ||
		matchTruncatedWriteApprovalServer(toolName, dynamicServers) !== undefined;
	const requiresWriteApproval =
		explicit?.requiresWriteApproval === true || managedMatch || dynamicMatch ? true : undefined;
	if (!annotations && !serverName && !toolNameSegment && requiresWriteApproval === undefined) {
		return undefined;
	}
	return {
		...(annotations ? { annotations } : {}),
		...(serverName ? { serverName } : {}),
		...(toolNameSegment ? { toolNameSegment } : {}),
		...(requiresWriteApproval !== undefined ? { requiresWriteApproval } : {}),
	};
}
