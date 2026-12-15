import type { mcpSettings } from "../../session-engine/mcp-settings";
import {
	type IntegrationToggleEntry,
	type McpServerRefreshResult,
	type McpToolInfo,
	NshHostError,
	type RpcHandler,
} from "../types";
import { formatMcpEntry } from "./acp-detect";
import { isPrototypeKey, sanitizeSecretText } from "./settings-guards";

const MCP_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface McpActionsDeps {
	readonly list: ReturnType<typeof mcpSettings>["list"];
	readonly tools: (name: string) => Promise<McpToolInfo[]>;
	readonly reload: () => Promise<unknown> | unknown;
}

function parseServerName(rawInput: unknown): string {
	const raw =
		typeof rawInput === "string"
			? rawInput
			: rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) && "name" in rawInput
				? (rawInput as { name?: unknown }).name
				: undefined;
	const name = typeof raw === "string" ? raw.trim() : "";
	if (!MCP_NAME_RE.test(name) || isPrototypeKey(name)) {
		throw new NshHostError("INVALID_ARGS", "Invalid MCP server name");
	}
	return name;
}

export function createMcpActionHandlers(deps: McpActionsDeps): Record<string, RpcHandler> {
	return {
		"settings.listMcpServers": async (): Promise<IntegrationToggleEntry[]> => deps.list().map(formatMcpEntry),
		"settings.refreshMcpServer": async (rawInput): Promise<McpServerRefreshResult> => {
			const name = parseServerName(rawInput);
			const start = Date.now();
			const entry = deps.list().find((s) => s.name === name);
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
				const tools = await deps.tools(name);
				await Promise.resolve(deps.reload()).catch(() => undefined);
				return {
					ok: true,
					name,
					toolCount: tools.length,
					tools,
					latencyMs: Date.now() - start,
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
