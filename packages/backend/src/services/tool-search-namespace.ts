import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripBom } from "@gyoungwe/drone-contracts";
import { getAgentDir } from "../session-engine/sdk";

const MCP_TOOL_NS_RE = /^mcp__([a-z0-9_]+?)__/iu;

export interface TargetMcpNamespace {
	readonly namespace: string;
	readonly configuredName?: string;
	readonly subQuery: string;
}

export function normalizeMcpNamespace(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/gu, "_")
		.replaceAll(/^_+|_+$/gu, "");
}

export function extractMcpToolNamespace(toolName: string): string | undefined {
	const match = MCP_TOOL_NS_RE.exec(toolName);
	return match?.[1]?.toLowerCase();
}

const VIEWER_SERVER_EXTRA_ALIASES: Readonly<Record<string, readonly string[]>> = {
	scientific_literature_citations_viewer_mcp: ["citations_viewer_mcp", "citations_viewer"],
	scientific_literature_dataset_viewer: ["dataset_viewer", "curated_dataset_viewer"],
};

function serverAliases(name: string): string[] {
	const ns = normalizeMcpNamespace(name);
	if (!ns) return [];
	const aliases = [ns];
	if (ns.endsWith("_mcp") && ns.length > 6) aliases.push(ns.slice(0, -4));
	const extra = VIEWER_SERVER_EXTRA_ALIASES[ns];
	if (extra) aliases.push(...extra);
	return aliases;
}

export function readConfiguredMcpServers(cwd?: string, projectTrusted = false): string[] {
	const paths = [join(getAgentDir(), "mcp.json")];
	if (cwd && projectTrusted) paths.push(join(cwd, ".pi", "mcp.json"));
	const names = new Set<string>();
	for (const filePath of paths) {
		if (!existsSync(filePath)) continue;
		try {
			const parsed = JSON.parse(stripBom(readFileSync(filePath, "utf8"))) as {
				mcpServers?: Record<string, { enabled?: boolean }>;
				servers?: Record<string, { enabled?: boolean }>;
			};
			for (const table of [parsed?.mcpServers, parsed?.servers]) {
				if (!table || typeof table !== "object") continue;
				for (const [name, cfg] of Object.entries(table)) {
					const trimmed = name.trim();
					if (!trimmed) continue;
					if (cfg && typeof cfg === "object" && cfg.enabled === false) {
						names.delete(trimmed);
						continue;
					}
					names.add(trimmed);
				}
			}
		} catch {
			// Ignore malformed config here; Pi's config loader surfaces diagnostics separately.
		}
	}
	return [...names];
}

export function resolveTargetMcpNamespace(
	query: string,
	allTools: ReturnType<ExtensionAPI["getAllTools"]>,
	configuredServers: readonly string[],
): TargetMcpNamespace | undefined {
	const trimmed = query.trim();
	if (!trimmed) return undefined;
	const parts = trimmed.split(/\s+/u);
	const head = parts[0] ?? "";
	const subQuery = parts.slice(1).join(" ").trim();
	const findConfigured = (ns: string) =>
		configuredServers.find((name) => serverAliases(name).includes(ns) || normalizeMcpNamespace(name) === ns);

	if (/^mcp__/iu.test(head)) {
		const rest = head.slice(5);
		const sepIdx = rest.indexOf("__");
		const rawNs = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
		const namespace = normalizeMcpNamespace(rawNs);
		if (!namespace) return undefined;
		const tail = sepIdx >= 0 ? rest.slice(sepIdx + 2) : "";
		return {
			namespace,
			configuredName: findConfigured(namespace),
			subQuery: [tail, subQuery].filter(Boolean).join(" ").trim(),
		};
	}

	if (parts.length > 1) return undefined;
	const norm = normalizeMcpNamespace(trimmed);
	if (!norm) return undefined;
	const configuredName = configuredServers.find((name) => serverAliases(name).includes(norm));
	if (configuredName) {
		return { namespace: normalizeMcpNamespace(configuredName), configuredName, subQuery: "" };
	}
	for (const tool of allTools) {
		const ns = extractMcpToolNamespace(tool.name);
		if (ns && serverAliases(ns).includes(norm)) return { namespace: ns, subQuery: "" };
	}
	return undefined;
}
