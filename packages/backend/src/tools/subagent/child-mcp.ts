import { existsSync, readFileSync } from "node:fs";
import type { BotHostRuntime } from "../../bots/host-runtime";
import { createNativeMcpExtension } from "../../mcp/native-extension";
import { createMcpPolicyExtension } from "../../mcp/policy-extension";
import { type InlineExtension, parseFrontmatter } from "../../session-engine/sdk";

function normalizeNames(values: readonly string[] | undefined): string[] {
	if (!values?.length) return [];
	const seen = new Set<string>();
	for (const raw of values) {
		const trimmed = raw.trim();
		if (trimmed) seen.add(trimmed);
	}
	return [...seen];
}

/** Extract `mcpServers` string list from a bot Markdown definition file's YAML frontmatter. */
export function parseBotMcpServers(sourcePath: string | undefined): string[] {
	if (!sourcePath || !existsSync(sourcePath)) return [];
	try {
		const { frontmatter } = parseFrontmatter<{ mcpServers?: unknown }>(readFileSync(sourcePath, "utf8"));
		if (!Array.isArray(frontmatter.mcpServers)) return [];
		return normalizeNames(frontmatter.mcpServers.filter((v): v is string => typeof v === "string"));
	} catch {
		return [];
	}
}

/**
 * Resolve the MCP server allowlist for a spawned child bot:
 * 1. Explicit `req.mcpServers` forwarded on `pi-bots:session.spawn/v1`;
 * 2. Frontmatter `mcpServers` from `req.sourcePath` or the resolved roster entry for `req.botId`.
 */
export async function resolveChildMcpServers(
	req: {
		readonly botId: string;
		readonly cwd: string;
		readonly mcpServers?: readonly string[];
		readonly sourcePath?: string;
	},
	deps: {
		readonly bots?: BotHostRuntime;
		readonly projectTrusted: boolean;
	},
): Promise<string[]> {
	if (req.botId.trim().toLowerCase() === "review") return [];
	const direct = normalizeNames(req.mcpServers);
	if (direct.length) return direct;
	const fromPath = parseBotMcpServers(req.sourcePath);
	if (fromPath.length) return fromPath;
	if (!deps.bots) return [];
	try {
		const roster = await deps.bots.readRoster({ cwd: req.cwd, projectTrusted: deps.projectTrusted });
		const entry = roster.find((item) => item.id === req.botId);
		return parseBotMcpServers(entry?.sourcePath);
	} catch {
		return [];
	}
}

/**
 * Mount native MCP + policy extensions for a child bot only when it explicitly declares non-empty `mcpServers`.
 * Uses `exposure: "deferred"` by default and strictly filters the global MCP registry to the bot's allowlist.
 */
export function childMcpExtensions(mcpServers: readonly string[], agentDir: string): InlineExtension[] {
	if (!mcpServers.length) return [];
	return [
		createNativeMcpExtension({
			agentDir,
			defaultExposure: "deferred",
			allowServers: mcpServers,
		}),
		createMcpPolicyExtension(),
	];
}
