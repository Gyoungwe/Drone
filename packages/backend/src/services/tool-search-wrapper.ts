import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	createToolSearchExtension,
	type InlineExtension,
	TOOL_SEARCH_TOOL_NAME,
} from "../session-engine/sdk";
import {
	extractMcpToolNamespace,
	readConfiguredMcpServers,
	resolveTargetMcpNamespace,
	type TargetMcpNamespace,
} from "./tool-search-namespace";

export const DRONE_TOOL_SEARCH_DEFAULT_LIMIT = 3;
export const DRONE_TOOL_SEARCH_MAX_LIMIT = 5;

export interface DroneToolSearchOptions {
	readonly listConfiguredMcpServers?: (cwd?: string) => readonly string[];
}

function tokenizeQuery(query: string): string[] {
	return [
		...new Set(
			query
				.toLowerCase()
				.split(/[^a-z0-9_\u4e00-\u9fff]+/u)
				.filter((tok) => tok.length >= 2),
		),
	];
}

const DECLARABLE_PROP_NAME_RE = /^[a-zA-Z0-9_.-]{1,64}$/u;

/** Mirrors Pi's `isMcpInputSchemaDeclarable` so exact-match loads never declare provider-rejected schemas. */
function isDeclarableToolSchema(schema: unknown): boolean {
	if (Array.isArray(schema)) return schema.every(isDeclarableToolSchema);
	if (typeof schema !== "object" || schema === null) return true;
	return Object.entries(schema).every(([key, value]) => {
		if (key === "properties" && typeof value === "object" && value !== null && !Array.isArray(value)) {
			return Object.entries(value).every(
				([name, prop]) => DECLARABLE_PROP_NAME_RE.test(name) && isDeclarableToolSchema(prop),
			);
		}
		return (
			key === "const" ||
			key === "enum" ||
			key === "default" ||
			key === "examples" ||
			isDeclarableToolSchema(value)
		);
	});
}

function findAlreadyActiveMatches(
	pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools">,
	query: string,
): string[] {
	const activeNames = pi.getActiveTools().filter((name) => name !== TOOL_SEARCH_TOOL_NAME);
	if (!activeNames.length) return [];
	const tokens = tokenizeQuery(query);
	if (!tokens.length) return [];
	const queryLower = query.trim().toLowerCase();
	const descByName = new Map(pi.getAllTools().map((tool) => [tool.name, tool.description.toLowerCase()]));
	const matched: string[] = [];
	for (const name of activeNames) {
		const lower = name.toLowerCase();
		const nameParts = lower.split(/[_-]+/u).filter((part) => part.length >= 2);
		const namePartSet = new Set(nameParts);
		const exactOrPart =
			lower === queryLower ||
			tokens.some(
				(tok) =>
					lower === tok ||
					namePartSet.has(tok) ||
					(tok.length >= 4 && nameParts.some((part) => part.startsWith(tok))),
			);
		if (exactOrPart) {
			matched.push(name);
			continue;
		}
		const desc = descByName.get(name) ?? "";
		if (tokens.length >= 2 && tokens.filter((tok) => tok.length >= 4 && desc.includes(tok)).length >= 2) {
			matched.push(name);
		}
	}
	return matched;
}

function findExactActiveMatch(pi: Pick<ExtensionAPI, "getActiveTools">, query: string): string | undefined {
	const trimmed = query.trim().toLowerCase();
	if (!trimmed || /\s/u.test(trimmed)) return undefined;
	return pi.getActiveTools().find((name) => name !== TOOL_SEARCH_TOOL_NAME && name.toLowerCase() === trimmed);
}

function findExactDeferredMatch(
	pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools">,
	query: string,
): { name: string; description: string } | undefined {
	const trimmed = query.trim().toLowerCase();
	if (!trimmed || /\s/u.test(trimmed)) return undefined;
	const activeSet = new Set(pi.getActiveTools());
	const tool = pi
		.getAllTools()
		.find(
			(item) =>
				!activeSet.has(item.name) &&
				(item.exposure === "deferred" || item.exposure === "codemode") &&
				item.name.toLowerCase() === trimmed &&
				isDeclarableToolSchema(item.parameters),
		);
	return tool ? { name: tool.name, description: tool.description } : undefined;
}

function prependAlreadyAvailable(text: string, alreadyAvailable: readonly string[]): string {
	if (!alreadyAvailable.length) return text;
	const prefix = `Already available (direct/active, no load needed): ${alreadyAvailable.join(", ")}`;
	return text ? `${prefix}\n${text}` : prefix;
}

function isValidOptionalLimit(rawLimit: unknown): boolean {
	return (
		rawLimit === undefined || (typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit > 0)
	);
}

function clampSearchLimit(rawLimit: unknown): unknown {
	if (rawLimit === undefined) return DRONE_TOOL_SEARCH_DEFAULT_LIMIT;
	if (typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit > 0) {
		return Math.min(DRONE_TOOL_SEARCH_MAX_LIMIT, rawLimit);
	}
	return rawLimit;
}

function scoreToolForSubQuery(
	tool: { name: string; description: string },
	tokens: readonly string[],
): number {
	if (!tokens.length) return 1;
	const lowerName = tool.name.toLowerCase();
	const lowerDesc = tool.description.toLowerCase();
	let score = 0;
	for (const tok of tokens) {
		if (lowerName.includes(tok)) score += 3;
		else if (lowerDesc.includes(tok)) score += 1;
	}
	return score;
}

function executeNamespaceScopedSearch(pi: ExtensionAPI, target: TargetMcpNamespace, rawLimit: unknown) {
	const allTools = pi.getAllTools();
	const inNamespace = allTools.filter(
		(tool) =>
			extractMcpToolNamespace(tool.name) === target.namespace &&
			(tool.exposure as string | undefined) !== "hidden",
	);
	if (!inNamespace.length) {
		const text = target.configuredName
			? `MCP server "${target.configuredName}" (namespace "mcp__${target.namespace}") is configured in mcp.json, but currently has no registered tools (pending hot reload, connecting, or connection failed). Next step: wait for turn-end reload or check MCP server status/configuration in Settings.`
			: `No tools are currently registered under MCP namespace "mcp__${target.namespace}". Next step: check configured MCP servers or install it via capability_acquire.`;
		return {
			content: [{ type: "text" as const, text }],
			details: {
				loaded: [] as string[],
				namespace: target.namespace,
				...(target.configuredName ? { server: target.configuredName } : {}),
				reason: target.configuredName ? "configured_but_unregistered" : "namespace_not_registered",
			},
		};
	}

	const activeSet = new Set(pi.getActiveTools());
	const tokens = tokenizeQuery(target.subQuery);
	const activeMatches = inNamespace
		.filter((t) => activeSet.has(t.name) && scoreToolForSubQuery(t, tokens) > 0)
		.map((t) => t.name);
	const clamped = clampSearchLimit(rawLimit);
	const limit = typeof clamped === "number" ? clamped : DRONE_TOOL_SEARCH_DEFAULT_LIMIT;
	const candidates = inNamespace
		.filter(
			(t) =>
				!activeSet.has(t.name) &&
				(t.exposure === "deferred" || t.exposure === "codemode") &&
				isDeclarableToolSchema(t.parameters),
		)
		.map((t) => ({ tool: t, score: scoreToolForSubQuery(t, tokens) }))
		.filter((item) => item.score > 0)
		.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
		.slice(0, limit)
		.map((item) => item.tool);

	if (candidates.length > 0) {
		pi.setActiveTools([...pi.getActiveTools(), ...candidates.map((t) => t.name)]);
		const lines = candidates.map((t) => `- ${t.name}: ${t.description.trim().split(/\r?\n/u)[0] ?? ""}`);
		const loadedText = `Loaded ${candidates.length} tool(s) from mcp__${target.namespace}. Available from your next call:\n${lines.join("\n")}`;
		return {
			content: [{ type: "text" as const, text: prependAlreadyAvailable(loadedText, activeMatches) }],
			details: {
				loaded: candidates.map((t) => t.name),
				namespace: target.namespace,
				...(activeMatches.length ? { alreadyAvailable: activeMatches } : {}),
			},
		};
	}

	if (activeMatches.length > 0) {
		return {
			content: [{ type: "text" as const, text: prependAlreadyAvailable("", activeMatches) }],
			details: { loaded: [] as string[], namespace: target.namespace, alreadyAvailable: activeMatches },
		};
	}

	const text = `MCP namespace "mcp__${target.namespace}" has ${inNamespace.length} registered tool(s), but none matched "${target.subQuery || target.namespace}" with a declarable schema.`;
	return {
		content: [{ type: "text" as const, text }],
		details: {
			loaded: [] as string[],
			namespace: target.namespace,
			reason: "no_declarable_match_in_namespace",
		},
	};
}

function wrapToolSearchExecute(
	pi: ExtensionAPI,
	baseDef: ToolDefinition,
	options?: DroneToolSearchOptions,
): ToolDefinition["execute"] {
	return async (toolCallId, rawParams, signal, onUpdate, ctx) => {
		const params = (rawParams ?? {}) as { query?: unknown; limit?: unknown };
		const query = typeof params.query === "string" ? params.query : "";
		const validLimit = isValidOptionalLimit(params.limit);

		const exactActive = validLimit && query.trim() ? findExactActiveMatch(pi, query) : undefined;
		if (exactActive) {
			return {
				content: [{ type: "text", text: prependAlreadyAvailable("", [exactActive]) }],
				details: { loaded: [], alreadyAvailable: [exactActive] },
			};
		}

		const exact = validLimit && query.trim() ? findExactDeferredMatch(pi, query) : undefined;
		const alreadyAvailable = query.trim() ? findAlreadyActiveMatches(pi, query) : [];
		if (exact) {
			pi.setActiveTools([...pi.getActiveTools(), exact.name]);
			const firstLine = exact.description.trim().split(/\r?\n/u)[0] ?? "";
			const loadedText = `Loaded 1 tool. It is available from your next call:\n- ${exact.name}: ${firstLine}`;
			return {
				content: [{ type: "text", text: prependAlreadyAvailable(loadedText, alreadyAvailable) }],
				details: { loaded: [exact.name], ...(alreadyAvailable.length ? { alreadyAvailable } : {}) },
			};
		}

		if (validLimit && query.trim()) {
			const projectTrusted = Boolean(
				(ctx as { isProjectTrusted?: () => boolean } | undefined)?.isProjectTrusted?.(),
			);
			const configured = options?.listConfiguredMcpServers
				? options.listConfiguredMcpServers(ctx?.cwd)
				: readConfiguredMcpServers(ctx?.cwd, projectTrusted);
			const targetNs = resolveTargetMcpNamespace(query, pi.getAllTools(), configured);
			if (targetNs) return executeNamespaceScopedSearch(pi, targetNs, params.limit);
		}

		const result = await baseDef.execute(
			toolCallId,
			{ ...params, limit: clampSearchLimit(params.limit) } as never,
			signal,
			onUpdate,
			ctx,
		);
		if (!alreadyAvailable.length) return result;
		const first = result.content[0];
		const baseText = first && first.type === "text" ? first.text : "";
		const nextContent =
			first && first.type === "text"
				? [
						{ ...first, text: prependAlreadyAvailable(baseText, alreadyAvailable) },
						...result.content.slice(1),
					]
				: [{ type: "text" as const, text: prependAlreadyAvailable("", alreadyAvailable) }, ...result.content];
		const baseDetails =
			result.details && typeof result.details === "object" ? (result.details as Record<string, unknown>) : {};
		return { ...result, content: nextContent, details: { ...baseDetails, alreadyAvailable } };
	};
}

/**
 * Thin Drone-side wrapper around Pi's built-in `tool_search` (no SDK fork):
 * 1. Reports matching direct/active tools upfront so the model never thinks `subagent` is missing.
 * 2. Tightens default limit to 3 and clamps explicit limit to 5 to protect prompt cache stability.
 * 3. Loads only the exact tool when the query is an exact deferred tool name.
 * 4. Enforces strict namespace scoping for explicit MCP server/prefix queries with deterministic diagnostics.
 */
export function createDroneToolSearchExtension(options?: DroneToolSearchOptions): InlineExtension {
	const innerFactory = createToolSearchExtension();
	return {
		name: "drone-tool-search",
		factory: (pi) => {
			let captured: ToolDefinition | undefined;
			const proxy = new Proxy(pi, {
				get(target, prop, receiver) {
					if (prop === "registerTool") {
						return (def: ToolDefinition) => {
							captured = def;
						};
					}
					return Reflect.get(target, prop, receiver);
				},
			});
			innerFactory(proxy);
			if (!captured) return;
			pi.registerTool({ ...captured, execute: wrapToolSearchExecute(pi, captured, options) });
		},
	};
}
