import type { mcpSettings } from "../../session-engine/mcp-settings";
import {
	type IntegrationToggleEntry,
	type McpReloadReceipt,
	type McpServerRefreshWithReloadResult,
	type McpToolInfo,
	NshHostError,
	type RpcHandler,
} from "../types";
import { formatMcpEntry } from "./mcp-validation";
import { isPrototypeKey, sanitizeSecretText } from "./settings-guards";

const MCP_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface McpActionsDeps {
	readonly list: (rawCwd?: unknown) => ReturnType<ReturnType<typeof mcpSettings>["list"]>;
	readonly tools: (name: string, rawCwd?: unknown) => Promise<McpToolInfo[]>;
	readonly resolveCwd?: (rawCwd?: unknown) => string | undefined;
	readonly reload: (
		targetCwd?: string,
	) => Promise<McpReloadReceipt | undefined> | McpReloadReceipt | undefined;
}

function parseServerRequest(rawInput: unknown, fallbackCwd?: unknown): { name: string; cwd?: unknown } {
	let rawName: unknown;
	let cwd = fallbackCwd;
	if (typeof rawInput === "string") {
		rawName = rawInput;
	} else if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
		const rec = rawInput as { name?: unknown; id?: unknown; cwd?: unknown; projectCwd?: unknown };
		rawName = rec.name ?? rec.id;
		cwd = rec.cwd ?? rec.projectCwd ?? fallbackCwd;
	}
	const name = typeof rawName === "string" ? rawName.trim() : "";
	if (!MCP_NAME_RE.test(name) || isPrototypeKey(name)) {
		throw new NshHostError("INVALID_ARGS", "Invalid MCP server name");
	}
	return { name, ...(cwd !== undefined ? { cwd } : {}) };
}

function parseListCwd(rawInput: unknown): unknown {
	if (typeof rawInput === "string") return rawInput;
	if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
		const rec = rawInput as { cwd?: unknown; projectCwd?: unknown };
		return rec.cwd ?? rec.projectCwd;
	}
	return undefined;
}

export function createMcpActionHandlers(deps: McpActionsDeps): Record<string, RpcHandler> {
	return {
		"settings.listMcpServers": async (rawInput): Promise<IntegrationToggleEntry[]> =>
			deps.list(parseListCwd(rawInput)).map(formatMcpEntry),
		"settings.refreshMcpServer": async (rawInput, rawCwd): Promise<McpServerRefreshWithReloadResult> => {
			const { name, cwd } = parseServerRequest(rawInput, rawCwd);
			const start = Date.now();
			const entry = deps.list(cwd).find((s) => s.name === name);
			if (!entry) {
				return {
					ok: false,
					name,
					toolCount: 0,
					tools: [],
					error: `Unknown MCP server: ${name}`,
					latencyMs: Date.now() - start,
				};
			}
			if (entry.config.enabled === false) {
				return {
					ok: false,
					name,
					toolCount: 0,
					tools: [],
					error: "MCP server is disabled",
					latencyMs: Date.now() - start,
				};
			}
			try {
				const tools = await deps.tools(name, cwd);
				const reloadCwd =
					(entry.scope === "project" || entry.override) && typeof cwd === "string" && cwd.trim()
						? (deps.resolveCwd?.(cwd) ?? cwd)
						: undefined;
				const reload = await Promise.resolve(deps.reload(reloadCwd)).catch(() => undefined);
				return {
					ok: true,
					name,
					toolCount: tools.length,
					tools,
					latencyMs: Date.now() - start,
					...(reload ? { reload } : {}),
				};
			} catch (error) {
				return {
					ok: false,
					name,
					toolCount: 0,
					tools: [],
					error: sanitizeSecretText(
						error instanceof Error ? error.message : String(error),
						"MCP refresh failed",
					),
					latencyMs: Date.now() - start,
				};
			}
		},
	};
}
