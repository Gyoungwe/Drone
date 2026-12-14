import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	createToolSearchExtension,
	type InlineExtension,
	TOOL_SEARCH_TOOL_NAME,
} from "../session-engine/sdk";

export const DRONE_TOOL_SEARCH_DEFAULT_LIMIT = 3;
export const DRONE_TOOL_SEARCH_MAX_LIMIT = 5;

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
		const nameParts = new Set(lower.split(/[_-]+/u).filter((part) => part.length >= 2));
		const exactOrSub =
			lower === queryLower ||
			tokens.some((tok) => lower === tok || (tok.length >= 3 && (lower.includes(tok) || nameParts.has(tok))));
		if (exactOrSub) {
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
				item.name.toLowerCase() === trimmed,
		);
	return tool ? { name: tool.name, description: tool.description } : undefined;
}

function prependAlreadyAvailable(text: string, alreadyAvailable: readonly string[]): string {
	if (!alreadyAvailable.length) return text;
	const prefix = `Already available (direct/active, no load needed): ${alreadyAvailable.join(", ")}`;
	return text ? `${prefix}\n${text}` : prefix;
}

function clampSearchLimit(rawLimit: unknown): unknown {
	if (rawLimit === undefined) return DRONE_TOOL_SEARCH_DEFAULT_LIMIT;
	if (typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit > 0) {
		return Math.min(DRONE_TOOL_SEARCH_MAX_LIMIT, rawLimit);
	}
	return rawLimit;
}

function wrapToolSearchExecute(pi: ExtensionAPI, baseDef: ToolDefinition): ToolDefinition["execute"] {
	return async (toolCallId, rawParams, signal, onUpdate, ctx) => {
		const params = (rawParams ?? {}) as { query?: unknown; limit?: unknown };
		const query = typeof params.query === "string" ? params.query : "";
		const alreadyAvailable = query.trim() ? findAlreadyActiveMatches(pi, query) : [];

		const exact = query.trim() ? findExactDeferredMatch(pi, query) : undefined;
		if (exact) {
			pi.setActiveTools([...pi.getActiveTools(), exact.name]);
			const firstLine = exact.description.trim().split(/\r?\n/u)[0] ?? "";
			const loadedText = `Loaded 1 tool. It is available from your next call:\n- ${exact.name}: ${firstLine}`;
			return {
				content: [{ type: "text", text: prependAlreadyAvailable(loadedText, alreadyAvailable) }],
				details: { loaded: [exact.name], ...(alreadyAvailable.length ? { alreadyAvailable } : {}) },
			};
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
 */
export function createDroneToolSearchExtension(): InlineExtension {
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
			pi.registerTool({ ...captured, execute: wrapToolSearchExecute(pi, captured) });
		},
	};
}
