import { RESOURCE_TOOLS } from "./mcp-lazy-matching";
import type { ExtensionAPI, ToolDefinition } from "./sdk";

interface RegisteredResourceOwner {
	readonly ownerKey: string;
	readonly serverNames?: ReadonlySet<string>;
	readonly def: ToolDefinition;
}

type ToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;
type StructuredContent = NonNullable<ToolResult["structuredContent"]>;
type ResourceExposure = "hidden" | "deferred" | "codemode" | "direct";

const EXPOSURE_RANK: Readonly<Record<ResourceExposure, number>> = {
	hidden: 0,
	deferred: 1,
	codemode: 2,
	direct: 3,
};

function normalizeExposure(exposure: ToolDefinition["exposure"]): ResourceExposure {
	if (exposure === "hidden" || exposure === "deferred" || exposure === "codemode" || exposure === "direct") {
		return exposure;
	}
	return "direct";
}

function resolveWidestExposure(owners: Iterable<RegisteredResourceOwner>): ResourceExposure {
	let widest: ResourceExposure = "hidden";
	for (const owner of owners) {
		const exp = normalizeExposure(owner.def.exposure);
		if (EXPOSURE_RANK[exp] > EXPOSURE_RANK[widest]) widest = exp;
	}
	return widest;
}

function extractText(result: ToolResult): string {
	const first = result.content?.[0];
	return first && first.type === "text" && typeof first.text === "string" ? first.text : "";
}

function readStructuredObject(result: ToolResult): Record<string, unknown> | undefined {
	const sc: unknown = result.structuredContent;
	return sc && typeof sc === "object" && !Array.isArray(sc) ? (sc as Record<string, unknown>) : undefined;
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
	const errors: unknown[] = [];
	for (const result of results) {
		const obj = readStructuredObject(result) ?? parseJsonObject(extractText(result));
		if (Array.isArray(obj?.[field])) merged.push(...obj[field]);
		if (Array.isArray(obj?.errors)) errors.push(...obj.errors);
	}
	const payload = (
		errors.length > 0 ? { [field]: merged, errors } : { [field]: merged }
	) as StructuredContent;
	return {
		content: [{ type: "text", text: JSON.stringify(payload) }],
		structuredContent: payload,
		details:
			errors.length > 0 ? { count: merged.length, errorCount: errors.length } : { count: merged.length },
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

async function executeComposite(
	toolName: string,
	ownersMap: ReadonlyMap<string, RegisteredResourceOwner>,
	args: Parameters<ToolDefinition["execute"]>,
): Promise<ToolResult> {
	const [toolCallId, rawParams, signal, onUpdate, ctx] = args;
	const owners = [...ownersMap.values()].filter((o) => normalizeExposure(o.def.exposure) !== "hidden");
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
}

/**
 * Aggregates `list_mcp_resources`, `list_mcp_resource_templates`, and `read_mcp_resource` across
 * the main `createMcpExtension` instance and all lazily mounted sub-instances so later sub-instances
 * never overwrite earlier servers' resource tools or downgrade their widest exposure.
 */
export class McpResourceToolAggregator {
	private readonly byTool = new Map<string, Map<string, RegisteredResourceOwner>>();
	private readonly lastTemplate = new Map<string, ToolDefinition>();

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
		this.lastTemplate.set(def.name, def);
		this.publishComposite(def.name, def);
	}

	unregisterOwner(ownerKey: string): void {
		for (const [toolName, owners] of this.byTool) {
			if (!owners.delete(ownerKey)) continue;
			const template = owners.values().next().value?.def ?? this.lastTemplate.get(toolName);
			if (template) this.publishComposite(toolName, template);
		}
	}

	private publishComposite(toolName: string, template: ToolDefinition): void {
		const ownersMap = this.byTool.get(toolName);
		if (!ownersMap) return;
		const exposure = resolveWidestExposure(ownersMap.values());
		this.pi.registerTool({
			...template,
			exposure,
			execute: (...args) => executeComposite(toolName, ownersMap, args),
		});
		if (exposure !== "direct") {
			const active = this.pi.getActiveTools();
			if (active.includes(toolName)) {
				this.pi.setActiveTools(active.filter((name) => name !== toolName));
			}
		}
	}
}
