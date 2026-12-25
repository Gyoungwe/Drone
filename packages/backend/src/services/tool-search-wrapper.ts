import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	isMcpServerAllowedByPolicy,
	isToolAllowedByPolicy,
	isToolSearchQueryBlocked,
	TURN_GATE_POLICY_CHANNEL,
	type TurnGatePolicy,
	type TurnGatePolicyRequest,
} from "@gyoungwe/drone-contracts";
import {
	createToolSearchExtension,
	type InlineExtension,
	isMcpInputSchemaDeclarable,
	TOOL_SEARCH_TOOL_NAME,
} from "../session-engine/sdk";
import {
	extractMcpToolNamespace,
	normalizeMcpNamespace,
	readConfiguredMcpServers,
	resolveTargetMcpNamespace,
	type TargetMcpNamespace,
} from "./tool-search-namespace";

export const DRONE_TOOL_SEARCH_DEFAULT_LIMIT = 3;
export const DRONE_TOOL_SEARCH_MAX_LIMIT = 5;
export const DRONE_MCP_IDLE_EVICT_TURNS = 10;

export interface DroneToolSearchOptions {
	readonly listConfiguredMcpServers?: (cwd?: string) => readonly string[];
	readonly idleEvictTurns?: number;
}

type McpEvictionTracker = ReturnType<typeof createMcpEvictionTracker>;

const isExternalMcpTool = (name: string): boolean => extractMcpToolNamespace(name) !== undefined;

function createMcpEvictionTracker(rawIdleTurns: number = DRONE_MCP_IDLE_EVICT_TURNS) {
	const idleEvictTurns = isPositiveInt(rawIdleTurns) ? rawIdleTurns : DRONE_MCP_IDLE_EVICT_TURNS;
	const activated = new Set<string>();
	const lastUsedTurn = new Map<string, number>();
	let currentTurn = 0;
	return {
		recordActivated(names: readonly string[], alreadyActive: ReadonlySet<string>) {
			for (const name of names) if (isExternalMcpTool(name) && !alreadyActive.has(name)) activated.add(name);
		},
		recordUsed(toolName: string) {
			if (activated.has(toolName)) lastUsedTurn.set(toolName, currentTurn);
		},
		nextTurn() {
			currentTurn += 1;
		},
		evictUnused(pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">): string[] {
			if (!activated.size) return [];
			const toEvict = new Set(
				[...activated].filter((n) => {
					const usedAt = lastUsedTurn.get(n);
					return usedAt === undefined || currentTurn - usedAt >= idleEvictTurns;
				}),
			);
			if (!toEvict.size) return [];
			const current = pi.getActiveTools();
			const next = current.filter((name) => !toEvict.has(name));
			for (const name of toEvict) {
				activated.delete(name);
				lastUsedTurn.delete(name);
			}
			if (next.length !== current.length) pi.setActiveTools(next);
			return [...toEvict];
		},
		reset: () => {
			activated.clear();
			lastUsedTurn.clear();
			currentTurn = 0;
		},
	};
}

function readToolGatePolicy(pi: ExtensionAPI, sessionId: string): TurnGatePolicy | undefined {
	if (!sessionId || typeof pi.events?.emit !== "function") return undefined;
	const req: TurnGatePolicyRequest = { v: 1, sessionId };
	pi.events.emit(TURN_GATE_POLICY_CHANNEL, req);
	return req.policy;
}
const filterAllowedTools = <T extends { name: string }>(tools: readonly T[], policy?: TurnGatePolicy): T[] =>
	policy ? tools.filter((tool) => isToolAllowedByPolicy(tool.name, policy)) : [...tools];

function activateTools(
	pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">,
	tracker: McpEvictionTracker,
	names: readonly string[],
	policy?: TurnGatePolicy,
): void {
	const allowed = policy ? names.filter((name) => isToolAllowedByPolicy(name, policy)) : names;
	if (!allowed.length) return;
	const current = pi.getActiveTools();
	tracker.recordActivated(allowed, new Set(current));
	pi.setActiveTools([...new Set([...current, ...allowed])]);
}

const tokenizeQuery = (query: string): string[] => [
	...new Set(
		query
			.toLowerCase()
			.split(/[^a-z0-9_\u4e00-\u9fff]+/u)
			.filter((tok) => tok.length >= 2),
	),
];
const isPositiveInt = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value > 0;
const clampSearchLimit = (rawLimit: unknown): unknown =>
	rawLimit === undefined
		? DRONE_TOOL_SEARCH_DEFAULT_LIMIT
		: isPositiveInt(rawLimit)
			? Math.min(DRONE_TOOL_SEARCH_MAX_LIMIT, rawLimit)
			: rawLimit;
const isSearchableCandidate = (
	tool: { name: string; exposure?: string; parameters?: unknown },
	activeSet: ReadonlySet<string>,
): boolean =>
	!activeSet.has(tool.name) &&
	(tool.exposure === "deferred" || tool.exposure === "codemode") &&
	isMcpInputSchemaDeclarable(tool.parameters);
const formatToolLine = (tool: { name: string; description: string }): string =>
	`- ${tool.name}: ${tool.description.trim().split(/\r?\n/u)[0] ?? ""}`;

function matchActiveTools(
	activeTools: readonly string[],
	query: string,
): { exact?: string; matched: string[] } {
	const trimmed = query.trim().toLowerCase();
	const active = activeTools.filter((name) => name !== TOOL_SEARCH_TOOL_NAME);
	if (!trimmed || !active.length) return { matched: [] };
	if (!/\s/u.test(trimmed)) {
		const exact = active.find((name) => name.toLowerCase() === trimmed);
		if (exact) return { exact, matched: [exact] };
	}
	const tokens = tokenizeQuery(trimmed);
	if (!tokens.length) return { matched: [] };
	return {
		matched: active.filter((name) => {
			const lower = name.toLowerCase();
			const parts = lower.split(/[_-]+/u).filter((part) => part.length >= 2);
			return tokens.some(
				(tok) =>
					lower === tok || parts.includes(tok) || (tok.length >= 4 && parts.some((p) => p.startsWith(tok))),
			);
		}),
	};
}

function findExactDeferredMatch(
	pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools">,
	query: string,
	policy?: TurnGatePolicy,
): { name: string; description: string } | undefined {
	const trimmed = query.trim().toLowerCase();
	if (!trimmed || /\s/u.test(trimmed)) return undefined;
	const activeSet = new Set(pi.getActiveTools());
	const tool = filterAllowedTools(pi.getAllTools(), policy).find(
		(item) => item.name.toLowerCase() === trimmed && isSearchableCandidate(item, activeSet),
	);
	return tool ? { name: tool.name, description: tool.description } : undefined;
}

function prependAlreadyAvailable(text: string, alreadyAvailable: readonly string[]): string {
	if (!alreadyAvailable.length) return text;
	const prefix = `Already available (direct/active, no load needed): ${alreadyAvailable.join(", ")}`;
	return text ? `${prefix}\n${text}` : prefix;
}

function scoreToolForSubQuery(
	tool: { name: string; description: string },
	tokens: readonly string[],
): number {
	if (!tokens.length) return 1;
	const lowerName = tool.name.toLowerCase();
	const lowerDesc = tool.description.toLowerCase();
	return tokens.reduce(
		(sum, tok) => sum + (lowerName.includes(tok) ? 3 : lowerDesc.includes(tok) ? 1 : 0),
		0,
	);
}

function getPendingMcpServers(pi: ExtensionAPI): { names: string[]; namespaces: Set<string> } {
	const names: string[] = [];
	const namespaces = new Set<string>();
	for (const { namespace } of pi.getPendingNamespaces?.() ?? []) {
		if (!/^mcp__/iu.test(namespace.name)) continue;
		const ns = normalizeMcpNamespace(namespace.name.slice(5));
		if (!ns) continue;
		namespaces.add(ns);
		names.push(namespace.aliases?.[0]?.trim() || ns);
	}
	return { names, namespaces };
}

const textResult = (text: string, details: Record<string, unknown>) => ({
	content: [{ type: "text" as const, text }],
	details,
});

function formatMissingNamespaceResult(target: TargetMcpNamespace, pending: boolean) {
	const known = Boolean(target.configuredName || pending);
	const serverLabel = target.configuredName ?? target.namespace;
	const text = known
		? `MCP server "${serverLabel}" (namespace "mcp__${target.namespace}") is configured in mcp.json, but currently has no registered tools (pending hot reload, connecting, or connection failed). Next step: wait for turn-end reload or check MCP server status/configuration in Settings.`
		: `No tools are currently registered under MCP namespace "mcp__${target.namespace}". Next step: check configured MCP servers or install it via capability_acquire.`;
	return textResult(text, {
		loaded: [] as string[],
		namespace: target.namespace,
		...(target.configuredName ? { server: target.configuredName } : {}),
		...(pending ? { pending: true } : {}),
		reason: known ? "configured_but_unregistered" : "namespace_not_registered",
	});
}

function executeNamespaceScopedSearch(
	pi: ExtensionAPI,
	tracker: McpEvictionTracker,
	target: TargetMcpNamespace,
	rawLimit: unknown,
	pendingNamespaces: ReadonlySet<string>,
	policy?: TurnGatePolicy,
) {
	const inNamespace = filterAllowedTools(pi.getAllTools(), policy).filter(
		(tool) =>
			extractMcpToolNamespace(tool.name) === target.namespace &&
			(tool.exposure as string | undefined) !== "hidden",
	);
	if (!inNamespace.length)
		return formatMissingNamespaceResult(target, pendingNamespaces.has(target.namespace));

	const activeSet = new Set(pi.getActiveTools());
	const tokens = tokenizeQuery(target.subQuery);
	const activeMatches = inNamespace
		.filter((t) => activeSet.has(t.name) && scoreToolForSubQuery(t, tokens) > 0)
		.map((t) => t.name);
	const clamped = clampSearchLimit(rawLimit);
	const limit = typeof clamped === "number" ? clamped : DRONE_TOOL_SEARCH_DEFAULT_LIMIT;
	const candidates = inNamespace
		.filter((t) => isSearchableCandidate(t, activeSet))
		.map((t) => ({ tool: t, score: scoreToolForSubQuery(t, tokens) }))
		.filter((item) => item.score > 0)
		.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
		.slice(0, limit)
		.map((item) => item.tool);

	if (candidates.length > 0) {
		const loaded = candidates.map((t) => t.name);
		activateTools(pi, tracker, loaded, policy);
		const loadedText = `Loaded ${loaded.length} tool(s) from mcp__${target.namespace}. Available from your next call:\n${candidates.map(formatToolLine).join("\n")}`;
		return textResult(prependAlreadyAvailable(loadedText, activeMatches), {
			loaded,
			namespace: target.namespace,
			...(activeMatches.length ? { alreadyAvailable: activeMatches } : {}),
		});
	}
	if (activeMatches.length > 0) {
		return textResult(prependAlreadyAvailable("", activeMatches), {
			loaded: [] as string[],
			namespace: target.namespace,
			alreadyAvailable: activeMatches,
		});
	}
	return textResult(
		`MCP namespace "mcp__${target.namespace}" has ${inNamespace.length} registered tool(s), but none matched "${target.subQuery || target.namespace}" with a declarable schema.`,
		{ loaded: [] as string[], namespace: target.namespace, reason: "no_declarable_match_in_namespace" },
	);
}

function wrapToolSearchExecute(
	pi: ExtensionAPI,
	tracker: McpEvictionTracker,
	baseDef: ToolDefinition,
	activePolicy: { current?: TurnGatePolicy },
	options?: DroneToolSearchOptions,
): ToolDefinition["execute"] {
	const blockedResult = textResult("No matching tools found.", { loaded: [], blocked: true });
	return async (toolCallId, rawParams, signal, onUpdate, ctx) => {
		const params = (rawParams ?? {}) as { query?: unknown; limit?: unknown };
		const query = typeof params.query === "string" ? params.query : "";
		const validLimit = params.limit === undefined || isPositiveInt(params.limit);
		const policy = readToolGatePolicy(pi, ctx?.sessionManager?.getSessionId?.() ?? "");
		activePolicy.current = policy;
		if (
			policy &&
			(!isToolAllowedByPolicy(TOOL_SEARCH_TOOL_NAME, policy) || isToolSearchQueryBlocked(query, policy))
		)
			return blockedResult;
		const visibleActive = policy
			? pi.getActiveTools().filter((name) => isToolAllowedByPolicy(name, policy))
			: pi.getActiveTools();
		const { exact: exactActive, matched: alreadyAvailable } = matchActiveTools(visibleActive, query);
		if (validLimit && exactActive)
			return textResult(prependAlreadyAvailable("", [exactActive]), {
				loaded: [],
				alreadyAvailable: [exactActive],
			});
		if (validLimit && query.trim()) {
			const exact = findExactDeferredMatch(pi, query, policy);
			if (exact) {
				activateTools(pi, tracker, [exact.name], policy);
				const loadedText = `Loaded 1 tool. It is available from your next call:\n${formatToolLine(exact)}`;
				return textResult(prependAlreadyAvailable(loadedText, alreadyAvailable), {
					loaded: [exact.name],
					...(alreadyAvailable.length ? { alreadyAvailable } : {}),
				});
			}
			const trusted = Boolean(
				(ctx as { isProjectTrusted?: () => boolean } | undefined)?.isProjectTrusted?.(),
			);
			const rawCfg = options?.listConfiguredMcpServers
				? options.listConfiguredMcpServers(ctx?.cwd)
				: readConfiguredMcpServers(ctx?.cwd, trusted);
			const allowMcp = (n: string) => isMcpServerAllowedByPolicy(n, policy);
			const pending = getPendingMcpServers(pi);
			const targetNs = resolveTargetMcpNamespace(query, filterAllowedTools(pi.getAllTools(), policy), [
				...new Set([...rawCfg.filter(allowMcp), ...pending.names.filter(allowMcp)]),
			]);
			if (targetNs && allowMcp(targetNs.namespace)) {
				const pendingNs = new Set([...pending.namespaces].filter(allowMcp));
				return executeNamespaceScopedSearch(pi, tracker, targetNs, params.limit, pendingNs, policy);
			}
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
		const nextContent =
			first?.type === "text"
				? [
						{ ...first, text: prependAlreadyAvailable(first.text, alreadyAvailable) },
						...result.content.slice(1),
					]
				: [{ type: "text" as const, text: prependAlreadyAvailable("", alreadyAvailable) }, ...result.content];
		const baseDetails =
			result.details && typeof result.details === "object" ? (result.details as Record<string, unknown>) : {};
		return { ...result, content: nextContent, details: { ...baseDetails, alreadyAvailable } };
	};
}

/** Thin Drone-side wrapper around Pi's built-in `tool_search` with turn-gate filtering and MCP eviction. */
export function createDroneToolSearchExtension(options?: DroneToolSearchOptions): InlineExtension {
	const innerFactory = createToolSearchExtension();
	return {
		name: "drone-tool-search",
		factory: (pi) => {
			const tracker = createMcpEvictionTracker(options?.idleEvictTurns);
			const activePolicy: { current?: TurnGatePolicy } = {};
			let captured: ToolDefinition | undefined;
			const proxy = new Proxy(pi, {
				get(target, prop, receiver) {
					if (prop === "registerTool")
						return (def: ToolDefinition) => {
							captured = def;
						};
					if (prop === "getAllTools")
						return () => filterAllowedTools(target.getAllTools(), activePolicy.current);
					if (prop === "setActiveTools")
						return (names: string[]) => {
							const gated = activePolicy.current
								? names.filter((n) => isToolAllowedByPolicy(n, activePolicy.current))
								: names;
							tracker.recordActivated(gated, new Set(target.getActiveTools()));
							target.setActiveTools(gated);
						};
					return Reflect.get(target, prop, receiver);
				},
			});
			innerFactory(proxy);
			if (!captured) return;
			const resetAll = () => {
				activePolicy.current = undefined;
				tracker.reset();
			};
			pi.on("session_start", resetAll);
			pi.on("tool_call", (event) => tracker.recordUsed(event.toolName));
			pi.on("tool_execution_start", (event) => tracker.recordUsed(event.toolName));
			pi.on("turn_start", () => tracker.nextTurn());
			pi.on("session_compact", () => void tracker.evictUnused(pi));
			pi.on("session_shutdown", resetAll);
			pi.registerTool({
				...captured,
				execute: wrapToolSearchExecute(pi, tracker, captured, activePolicy, options),
			});
		},
	};
}
