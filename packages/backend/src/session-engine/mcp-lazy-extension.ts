import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { HostMcpTransportPool, hostMcpTransportPool } from "./mcp-transport-pool";
import {
	createMcpExtension,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	type LoadedMcpConfig,
	type McpExtensionOptions,
	type McpServerEntry,
	TOOL_SEARCH_TOOL_NAME,
} from "./sdk";

const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const piMcpModule: {
	MCP_SERVERS_SECTION: string;
	renderServersSection: (servers: readonly { entry: McpServerEntry }[]) => string | undefined;
} = requirePi("./extensions/mcp/index.js");

const RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

function configuredExposures(entry: McpServerEntry): Set<string> {
	const base = entry.config.exposure ?? "codemode";
	return new Set([base, ...Object.values(entry.config.toolExposure ?? {})]);
}

/**
 * True when an enabled MCP server exposes only deferred (and optionally hidden) tools, with neither
 * `direct` nor `codemode` tools. Such servers must NOT pre-spawn child processes during session init.
 */
export function isDeferredOnlyMcpServer(entry: McpServerEntry): boolean {
	if (entry.config.enabled === false) return false;
	const exposures = configuredExposures(entry);
	return exposures.has("deferred") && !exposures.has("direct") && !exposures.has("codemode");
}

function normalizeToken(value: string): string {
	return value.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");
}

function matchLazyServersForQuery(
	query: string,
	lazyEntries: readonly McpServerEntry[],
	pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools">,
): McpServerEntry[] {
	if (lazyEntries.length === 0) return [];
	const trimmed = query.trim().toLowerCase();
	if (!trimmed) return [...lazyEntries];
	const effective = trimmed.startsWith("select:") ? trimmed.slice(7).trim() : trimmed;

	// If the query is an exact match for an already active non-MCP tool, do not wake any MCP server.
	if (!/\s/u.test(effective)) {
		const activeMatch = pi
			.getActiveTools()
			.some((name) => name !== TOOL_SEARCH_TOOL_NAME && name.toLowerCase() === effective);
		if (activeMatch) return [];
	}

	const normQuery = normalizeToken(effective);
	const tokens = effective
		.split(/[^a-z0-9_\u4e00-\u9fff]+/u)
		.map(normalizeToken)
		.filter((tok) => tok.length >= 2);

	const targeted = lazyEntries.filter((entry) => {
		const nameNorm = normalizeToken(entry.name);
		const nsNorm = normalizeToken(mcpNamespace(entry.name));
		if (normQuery.includes(nsNorm) || normQuery.includes(nameNorm)) return true;
		return tokens.some(
			(tok) =>
				tok === nameNorm ||
				tok === nsNorm ||
				(tok.length >= 4 && (nameNorm.includes(tok) || nsNorm.includes(tok))),
		);
	});
	if (targeted.length > 0) return targeted;

	// Check if an already-registered deferred tool matches the query before waking all lazy servers.
	const activeSet = new Set(pi.getActiveTools());
	const hasRegisteredMatch = pi.getAllTools().some((tool) => {
		if (activeSet.has(tool.name) || tool.exposure !== "deferred") return false;
		const lower = tool.name.toLowerCase();
		return lower === trimmed || tokens.some((tok) => lower.includes(tok));
	});
	return hasRegisteredMatch ? [] : [...lazyEntries];
}

function matchLazyServerForToolName(
	toolName: string,
	lazyEntries: readonly McpServerEntry[],
): McpServerEntry[] {
	if (RESOURCE_TOOLS.has(toolName)) return [...lazyEntries];
	if (!toolName.startsWith("mcp__")) return [];
	const rest = toolName.slice(5);
	const sepIdx = rest.indexOf("__");
	if (sepIdx <= 0) return [];
	const ns = normalizeToken(`mcp__${rest.slice(0, sepIdx)}`);
	return lazyEntries.filter((entry) => normalizeToken(mcpNamespace(entry.name)) === ns);
}

export interface LazyMcpExtensionOptions extends McpExtensionOptions {
	/** Transport pool for idle TTL eviction and deterministic session/host cleanup. */
	readonly transportPool?: HostMcpTransportPool;
}

type RegisteredMcpEntry = ReturnType<ExtensionAPI["getMcpServers"]>[number];
type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;

function ensureToolSearchActive(pi: ExtensionAPI): void {
	const hasToolSearch = pi
		.getAllTools()
		.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME && Boolean(tool.reachesTools));
	if (!hasToolSearch) return;
	const active = pi.getActiveTools();
	if (!active.includes(TOOL_SEARCH_TOOL_NAME)) {
		pi.setActiveTools([...active, TOOL_SEARCH_TOOL_NAME]);
	}
}

function mergeLazyServersSection(
	existing: string | undefined,
	pending: readonly McpServerEntry[],
): string | undefined {
	const lazySection = piMcpModule.renderServersSection(pending.map((entry) => ({ entry })));
	if (!lazySection) return existing;
	if (!existing) return lazySection;
	const existingLines = existing.split("\n");
	const lazyLines = lazySection.split("\n");
	const intro = existingLines[0] ?? "";
	const nextIntro = intro.includes("`tool_search`")
		? intro
		: `${intro} Load the tools of \`tool_search\` servers with \`tool_search\`.`;
	const seen = new Set(existingLines.slice(1));
	const extraBullets = lazyLines.slice(1).filter((line) => !seen.has(line));
	return [nextIntro, ...existingLines.slice(1), ...extraBullets].join("\n");
}

interface LazyMcpState {
	readonly scopeId: string;
	readonly lazyPending: Map<string, McpServerEntry>;
	readonly activatedLazy: RegisteredMcpEntry[];
	readonly inFlightActivations: Map<string, Promise<void>>;
	mcpChangeHandlers: EventHandler[];
}

async function activateLazyMcpServers(
	state: LazyMcpState,
	targets: readonly McpServerEntry[],
	ctx: ExtensionContext,
): Promise<void> {
	const toStart: McpServerEntry[] = [];
	const waiters: Promise<void>[] = [];
	for (const entry of targets) {
		const existing = state.inFlightActivations.get(entry.name);
		if (existing) {
			waiters.push(existing);
			continue;
		}
		if (!state.lazyPending.has(entry.name)) continue;
		state.lazyPending.delete(entry.name);
		state.activatedLazy.push({ name: entry.name, config: entry.config, extensionPath: entry.source });
		toStart.push(entry);
	}
	if (toStart.length > 0) {
		const startedNames = new Set(toStart.map((entry) => entry.name));
		const activation = (async () => {
			try {
				for (const handler of state.mcpChangeHandlers) await handler({}, ctx);
			} catch (error) {
				for (const entry of toStart) state.lazyPending.set(entry.name, entry);
				for (let i = state.activatedLazy.length - 1; i >= 0; i -= 1) {
					if (startedNames.has(state.activatedLazy[i]?.name ?? "")) state.activatedLazy.splice(i, 1);
				}
				throw error;
			}
		})().finally(() => {
			for (const entry of toStart) state.inFlightActivations.delete(entry.name);
		});
		for (const entry of toStart) state.inFlightActivations.set(entry.name, activation);
		waiters.push(activation);
	}
	if (waiters.length > 0) await Promise.all(waiters);
}

const LAZY_WAKE_MCP_ACTIONS = new Set(["reconnect", "login", "logout"]);

function createProxyPi(pi: ExtensionAPI, state: LazyMcpState): ExtensionAPI {
	return new Proxy(pi, {
		get(target, prop, receiver) {
			if (prop === "getMcpServers") {
				return () => [...target.getMcpServers(), ...state.activatedLazy];
			}
			if (prop === "on") {
				return (eventName: string, handler: EventHandler) => {
					if (eventName === "mcp_servers_change") {
						state.mcpChangeHandlers = [...state.mcpChangeHandlers, handler];
					}
					return target.on(eventName as never, handler as never);
				};
			}
			if (prop === "registerCommand") {
				return (name: string, cmd: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
					if (name !== "mcp") return target.registerCommand(name, cmd);
					return target.registerCommand(name, {
						...cmd,
						handler: async (args: string, ctx) => {
							const [action, serverName] = args.trim().split(/\s+/u).filter(Boolean);
							if (action && LAZY_WAKE_MCP_ACTIONS.has(action) && state.lazyPending.size > 0) {
								const targets = serverName
									? [...state.lazyPending.values()].filter((s) => s.name === serverName)
									: action === "reconnect"
										? [...state.lazyPending.values()]
										: [];
								if (targets.length > 0) await activateLazyMcpServers(state, targets, ctx);
							}
							return cmd.handler(args, ctx);
						},
					});
				};
			}
			return Reflect.get(target, prop, receiver);
		},
	});
}

function attachLazyHooks(
	pi: ExtensionAPI,
	state: LazyMcpState,
	pool: HostMcpTransportPool,
	options: LazyMcpExtensionOptions,
): void {
	// Register lazy activation BEFORE inner createMcpExtension's tool_call handler.
	pi.on("tool_call", async (event, ctx) => {
		if (state.lazyPending.size === 0) return;
		const pendingList = [...state.lazyPending.values()];
		let targets: McpServerEntry[];
		if (event.toolName === TOOL_SEARCH_TOOL_NAME) {
			const rawQuery =
				event.input && typeof event.input === "object"
					? (event.input as { query?: unknown }).query
					: undefined;
			targets = matchLazyServersForQuery(typeof rawQuery === "string" ? rawQuery : "", pendingList, pi);
		} else {
			targets = matchLazyServerForToolName(event.toolName, pendingList);
		}
		if (targets.length > 0) await activateLazyMcpServers(state, targets, ctx);
	});

	const baseLoadConfig = options.loadConfig;
	const innerFactory = createMcpExtension({
		...options,
		createTransport: pool.factoryForScope(state.scopeId),
		loadConfig: baseLoadConfig
			? (ctx: ExtensionContext): LoadedMcpConfig => {
					state.lazyPending.clear();
					state.activatedLazy.length = 0;
					state.inFlightActivations.clear();
					const loaded = baseLoadConfig(ctx);
					const eager: McpServerEntry[] = [];
					for (const entry of loaded.servers) {
						if (isDeferredOnlyMcpServer(entry)) state.lazyPending.set(entry.name, entry);
						else eager.push(entry);
					}
					return { ...loaded, servers: eager };
				}
			: undefined,
	});

	innerFactory(createProxyPi(pi, state));

	pi.on("before_agent_start", (event) => {
		if (state.lazyPending.size === 0) return;
		ensureToolSearchActive(pi);
		const merged = mergeLazyServersSection(
			event.systemPromptOptions.sections[piMcpModule.MCP_SERVERS_SECTION],
			[...state.lazyPending.values()],
		);
		if (merged) event.systemPromptOptions.sections[piMcpModule.MCP_SERVERS_SECTION] = merged;
	});

	pi.on("session_shutdown", async () => {
		state.lazyPending.clear();
		state.activatedLazy.length = 0;
		state.inFlightActivations.clear();
		await pool.disposeScope(state.scopeId);
	});
}

/**
 * Drone wrapper around Pi's built-in `createMcpExtension` that:
 * 1. Defers spawning child processes for `deferred`-only MCP servers until first actual use
 *    (`tool_search`, direct `mcp__*` tool call, MCP resource tool, or explicit `/mcp reconnect`).
 * 2. Keeps deferred servers visible in the `mcp_servers` system prompt section and activates `tool_search`.
 * 3. Routes all spawned transports through `HostMcpTransportPool` for idle TTL reaping and clean shutdown.
 */
export function createLazyMcpExtension(options: LazyMcpExtensionOptions = {}): ExtensionFactory {
	const pool =
		options.transportPool ??
		(options.createTransport
			? new HostMcpTransportPool({ baseFactory: options.createTransport })
			: hostMcpTransportPool);

	return (pi: ExtensionAPI) => {
		const state: LazyMcpState = {
			scopeId: randomUUID(),
			lazyPending: new Map(),
			activatedLazy: [],
			inFlightActivations: new Map(),
			mcpChangeHandlers: [],
		};
		attachLazyHooks(pi, state, pool, options);
	};
}
