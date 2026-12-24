import { RESOURCE_TOOLS } from "./mcp-lazy-matching";
import type { ExtensionAPI, ToolDefinition } from "./sdk";

interface RegisteredResourceOwner {
	readonly ownerKey: string;
	readonly serverNames?: ReadonlySet<string>;
	readonly def: ToolDefinition;
}

type ToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;

function extractText(result: ToolResult): string {
	const first = result.content?.[0];
	return first && first.type === "text" && typeof first.text === "string" ? first.text : "";
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(text);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function mergeListResults(toolName: string, results: readonly ToolResult[]): ToolResult {
	const field = toolName === "list_mcp_resource_templates" ? "resourceTemplates" : "resources";
	const merged: unknown[] = [];
	for (const result of results) {
		const obj = parseJsonObject(extractText(result));
		const items = obj?.[field];
		if (Array.isArray(items)) merged.push(...items);
	}
	return {
		content: [{ type: "text", text: JSON.stringify({ [field]: merged }) }],
		details: { count: merged.length },
	};
}

function findOwnerForServer(
	owners: readonly RegisteredResourceOwner[],
	serverName: string,
): RegisteredResourceOwner | undefined {
	const exactSub = owners.find((o) => o.serverNames?.has(serverName));
	if (exactSub) return exactSub;
	return owners.find((o) => o.ownerKey === "main") ?? owners[0];
}

/**
 * Aggregates `list_mcp_resources`, `list_mcp_resource_templates`, and `read_mcp_resource` across
 * the main `createMcpExtension` instance and all lazily mounted sub-instances so later sub-instances
 * never overwrite earlier servers' resource tools.
 */
export class McpResourceToolAggregator {
	private readonly byTool = new Map<string, Map<string, RegisteredResourceOwner>>();

	constructor(private readonly pi: ExtensionAPI) {}

	isResourceTool(name: string): boolean {
		return RESOURCE_TOOLS.has(name);
	}

	register(ownerKey: string, def: ToolDefinition, serverNames?: ReadonlySet<string>): void {
		let owners = this.byTool.get(def.name);
		if (!owners) {
			owners = new Map();
			this.byTool.set(def.name, owners);
		}
		owners.set(ownerKey, { ownerKey, serverNames, def });
		this.publishComposite(def.name, def);
	}

	unregisterOwner(ownerKey: string): void {
		for (const owners of this.byTool.values()) {
			owners.delete(ownerKey);
		}
	}

	private publishComposite(toolName: string, template: ToolDefinition): void {
		const ownersMap = this.byTool.get(toolName);
		if (!ownersMap) return;
		this.pi.registerTool({
			...template,
			execute: async (toolCallId, rawParams, signal, onUpdate, ctx) => {
				const owners = [...ownersMap.values()];
				if (owners.length === 0) {
					return { content: [{ type: "text", text: "No MCP resource servers connected." }], details: {} };
				}
				const serverParam =
					rawParams &&
					typeof rawParams === "object" &&
					typeof (rawParams as { server?: unknown }).server === "string"
						? (rawParams as { server: string }).server.trim()
						: "";
				if (toolName === "read_mcp_resource") {
					if (serverParam) {
						const target = findOwnerForServer(owners, serverParam);
						if (target) return target.def.execute(toolCallId, rawParams, signal, onUpdate, ctx);
					}
					let lastError: unknown;
					for (const owner of owners) {
						try {
							return await owner.def.execute(toolCallId, rawParams, signal, onUpdate, ctx);
						} catch (error) {
							lastError = error;
						}
					}
					throw lastError ?? new Error("MCP resource not found");
				}
				if (serverParam) {
					const target = findOwnerForServer(owners, serverParam);
					if (target) return target.def.execute(toolCallId, rawParams, signal, onUpdate, ctx);
				}
				const results = await Promise.all(
					owners.map((owner) => owner.def.execute(toolCallId, rawParams, signal, onUpdate, ctx)),
				);
				return results.length === 1 && results[0] ? results[0] : mergeListResults(toolName, results);
			},
		});
	}
}
