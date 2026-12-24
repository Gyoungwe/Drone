import { randomUUID } from "node:crypto";
import {
	formatLazyPendingLines,
	isDeferredOnlyMcpServer,
	MCP_SERVERS_SECTION_KEY,
	matchLazyServerForToolName,
	matchLazyServersForQuery,
	mergeLazyServersSection,
	selectWakeTargetsForCommand,
} from "./mcp-lazy-matching";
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

export { isDeferredOnlyMcpServer } from "./mcp-lazy-matching";

export interface LazyMcpExtensionOptions extends McpExtensionOptions {
	/** Transport pool for idle TTL eviction and deterministic session/host cleanup. */
	readonly transportPool?: HostMcpTransportPool;
}

type McpCommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;

interface ActivatedSubInstance {
	readonly serverNames: ReadonlySet<string>;
	readonly shutdownHandlers: EventHandler[];
	mcpCommand?: (args: string, ctx: ExtensionContext) => Promise<void> | void;
}

interface LazyMcpState {
	readonly scopeId: string;
	readonly lazyPending: Map<string, McpServerEntry>;
	readonly inFlightActivations: Map<string, Promise<void>>;
	readonly subInstances: ActivatedSubInstance[];
	eagerServerCount: number;
	projectConfig?: string;
	autoEnableCodemode?: boolean;
}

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

function mountActivatedSubInstance(
	pi: ExtensionAPI,
	state: LazyMcpState,
	targets: readonly McpServerEntry[],
	pool: HostMcpTransportPool,
	options: LazyMcpExtensionOptions,
): { readonly instance: ActivatedSubInstance; readonly startHandlers: EventHandler[] } {
	const startHandlers: EventHandler[] = [];
	const instance: ActivatedSubInstance = {
		serverNames: new Set(targets.map((entry) => entry.name)),
		shutdownHandlers: [],
	};
	const subFactory = createMcpExtension({
		...options,
		createTransport: pool.factoryForScope(state.scopeId),
		loadConfig: () => ({
			servers: [...targets],
			errors: [],
			...(state.projectConfig ? { projectConfig: state.projectConfig } : {}),
			...(state.autoEnableCodemode !== undefined ? { autoEnableCodemode: state.autoEnableCodemode } : {}),
		}),
	});
	const subPi = new Proxy(pi, {
		get(target, prop, receiver) {
			if (prop === "getMcpServers") return () => [];
			if (prop === "on") {
				return (eventName: string, handler: EventHandler) => {
					if (eventName === "session_start") {
						startHandlers.push(handler);
						return undefined;
					}
					if (eventName === "session_shutdown") {
						instance.shutdownHandlers.push(handler);
						return undefined;
					}
					return target.on(eventName as never, handler as never);
				};
			}
			if (prop === "registerCommand") {
				return (name: string, cmd: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
					if (name === "mcp") {
						instance.mcpCommand = (args, ctx) => cmd.handler(args, ctx as Parameters<McpCommandHandler>[1]);
						return undefined;
					}
					return target.registerCommand(name, cmd);
				};
			}
			return Reflect.get(target, prop, receiver);
		},
	});
	subFactory(subPi);
	return { instance, startHandlers };
}

async function activateLazyMcpServers(
	pi: ExtensionAPI,
	state: LazyMcpState,
	targets: readonly McpServerEntry[],
	ctx: ExtensionContext,
	pool: HostMcpTransportPool,
	options: LazyMcpExtensionOptions,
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
		toStart.push(entry);
	}
	if (toStart.length > 0) {
		const activation = (async () => {
			const { instance, startHandlers } = mountActivatedSubInstance(pi, state, toStart, pool, options);
			state.subInstances.push(instance);
			try {
				for (const handler of startHandlers) await handler({}, ctx);
				if (instance.mcpCommand) {
					const silentCtx: ExtensionContext = {
						...ctx,
						ui: { ...ctx.ui, notify: () => undefined, setStatus: () => undefined },
					};
					await instance.mcpCommand("", silentCtx);
				}
			} catch (error) {
				const idx = state.subInstances.indexOf(instance);
				if (idx >= 0) state.subInstances.splice(idx, 1);
				for (const entry of toStart) state.lazyPending.set(entry.name, entry);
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

async function handleMcpStatusCommand(
	state: LazyMcpState,
	baseHandler: McpCommandHandler,
	ctx: Parameters<McpCommandHandler>[1],
): Promise<void> {
	const lines: string[] = [];
	const captureCtx = {
		...ctx,
		ui: {
			...ctx.ui,
			notify: (msg: string) => {
				if (!msg.startsWith("No MCP servers configured")) lines.push(msg);
			},
		},
	};
	if (state.eagerServerCount > 0) await baseHandler("", captureCtx);
	for (const sub of state.subInstances) {
		if (sub.mcpCommand) await sub.mcpCommand("", captureCtx);
	}
	const lazyLines = formatLazyPendingLines(state.lazyPending);
	if (lazyLines.length > 0) {
		lines.push(lines.length === 0 ? `MCP servers:\n${lazyLines.join("\n")}` : lazyLines.join("\n"));
	}
	if (lines.length === 0) {
		await baseHandler("", ctx);
		return;
	}
	ctx.ui.notify(lines.join("\n"), "info");
}

function wrapMcpCommandHandler(
	pi: ExtensionAPI,
	state: LazyMcpState,
	baseHandler: McpCommandHandler,
	pool: HostMcpTransportPool,
	options: LazyMcpExtensionOptions,
): McpCommandHandler {
	return async (args: string, ctx) => {
		const [action, serverName] = args.trim().split(/\s+/u).filter(Boolean);
		if (!action && ctx.mode !== "tui" && (state.lazyPending.size > 0 || state.subInstances.length > 0)) {
			await handleMcpStatusCommand(state, baseHandler, ctx);
			return;
		}
		const wakeTargets = selectWakeTargetsForCommand(action, serverName, state.lazyPending);
		if (wakeTargets.length > 0) await activateLazyMcpServers(pi, state, wakeTargets, ctx, pool, options);
		if (serverName) {
			const owner = state.subInstances.find((sub) => sub.serverNames.has(serverName));
			if (owner?.mcpCommand) {
				await owner.mcpCommand(args, ctx);
				return;
			}
		} else if (action && state.eagerServerCount === 0 && state.subInstances.length > 0) {
			const targetSub = state.subInstances.find((sub) => Boolean(sub.mcpCommand));
			if (targetSub?.mcpCommand) {
				await targetSub.mcpCommand(args, ctx);
				return;
			}
		}
		await baseHandler(args, ctx);
	};
}

function attachLazyHooks(
	pi: ExtensionAPI,
	state: LazyMcpState,
	pool: HostMcpTransportPool,
	options: LazyMcpExtensionOptions,
): void {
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
		if (targets.length > 0) await activateLazyMcpServers(pi, state, targets, ctx, pool, options);
	});

	const baseLoadConfig = options.loadConfig;
	const innerFactory = createMcpExtension({
		...options,
		createTransport: pool.factoryForScope(state.scopeId),
		loadConfig: baseLoadConfig
			? (ctx: ExtensionContext): LoadedMcpConfig => {
					state.lazyPending.clear();
					state.inFlightActivations.clear();
					const loaded = baseLoadConfig(ctx);
					state.projectConfig = loaded.projectConfig;
					state.autoEnableCodemode = loaded.autoEnableCodemode;
					const eager: McpServerEntry[] = [];
					for (const entry of loaded.servers) {
						if (isDeferredOnlyMcpServer(entry)) state.lazyPending.set(entry.name, entry);
						else eager.push(entry);
					}
					state.eagerServerCount = eager.length;
					return { ...loaded, servers: eager };
				}
			: undefined,
	});

	const mainProxyPi = new Proxy(pi, {
		get(target, prop, receiver) {
			if (prop === "registerCommand") {
				return (name: string, cmd: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
					if (name !== "mcp") return target.registerCommand(name, cmd);
					return target.registerCommand(name, {
						...cmd,
						handler: wrapMcpCommandHandler(pi, state, cmd.handler, pool, options),
					});
				};
			}
			return Reflect.get(target, prop, receiver);
		},
	});
	innerFactory(mainProxyPi);

	pi.on("before_agent_start", (event) => {
		if (state.lazyPending.size === 0) return;
		ensureToolSearchActive(pi);
		const merged = mergeLazyServersSection(event.systemPromptOptions.sections[MCP_SERVERS_SECTION_KEY], [
			...state.lazyPending.values(),
		]);
		if (merged) event.systemPromptOptions.sections[MCP_SERVERS_SECTION_KEY] = merged;
	});

	pi.on("session_shutdown", async () => {
		state.lazyPending.clear();
		state.inFlightActivations.clear();
		const subs = state.subInstances.splice(0);
		for (const sub of subs) {
			for (const handler of sub.shutdownHandlers) await handler({}, {} as ExtensionContext);
		}
		await pool.disposeScope(state.scopeId);
	});
}

/**
 * Drone wrapper around Pi's built-in `createMcpExtension` that:
 * 1. Defers spawning child processes for `deferred`-only MCP servers until first actual use.
 * 2. Preserves original `scope`/`override` by mounting activated servers via native `loadConfig`.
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
			inFlightActivations: new Map(),
			subInstances: [],
			eagerServerCount: 0,
		};
		attachLazyHooks(pi, state, pool, options);
	};
}
