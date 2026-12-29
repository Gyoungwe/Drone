import { randomUUID } from "node:crypto";
import {
	hasActiveTurnGatePolicy,
	isMcpServerAllowedByPolicy,
	isToolAllowedByPolicy,
	isToolSearchQueryBlocked,
	stripPiPrefix,
} from "@gyoungwe/drone-contracts";
import {
	createLazyAbortError,
	isLazyAbortError,
	LazyAbortScope,
	raceWithAbort,
	runAbortableSubStart,
} from "./mcp-lazy-abort";
import {
	buildMcpTailUpdateContext,
	createFrozenMcpPromptState,
	type FrozenMcpPromptState,
	formatCombinedMcpStatus,
	isDeferredOnlyMcpServer,
	matchLazyServerForToolName,
	matchLazyServersForQuery,
	mergeLazyBeforeAgentStart,
	noteActivatedLazyServers,
	readLazyTurnGatePolicy,
	resetFrozenMcpPromptState,
	selectWakeTargetsForCommand,
} from "./mcp-lazy-matching";
import { McpResourceToolAggregator } from "./mcp-lazy-resources";
import {
	applyDesktopSnapshotDefaults,
	DesktopOutputCompactor,
	handleManagedDesktopToolResult,
} from "./mcp-managed-desktop";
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
	type ToolDefinition,
} from "./sdk";

export {
	isDeferredOnlyMcpServer,
	MCP_TAIL_UPDATE_CUSTOM_TYPE,
	stripTransientConnectingText,
} from "./mcp-lazy-matching";
export interface LazyMcpExtensionOptions extends McpExtensionOptions {
	readonly transportPool?: HostMcpTransportPool;
}
type McpCommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;

interface ActivatedSubInstance {
	readonly ownerKey: string;
	readonly serverNames: ReadonlySet<string>;
	readonly shutdownHandlers: EventHandler[];
	readonly beforeAgentStartHandlers: EventHandler[];
	mcpCommand?: (args: string, ctx: ExtensionContext) => Promise<void> | void;
}
interface LazyMcpState {
	readonly scopeId: string;
	readonly lazyPending: Map<string, McpServerEntry>;
	readonly inFlightActivations: Map<string, Promise<void>>;
	readonly subInstances: ActivatedSubInstance[];
	readonly resources: McpResourceToolAggregator;
	readonly desktopCompactor: DesktopOutputCompactor;
	readonly eagerServerNames: Set<string>;
	readonly aborts: LazyAbortScope;
	readonly frozenPrompt: FrozenMcpPromptState;
	unbindSessionScope?: () => void;
	unbindAbortHook?: () => void;
	eagerServerCount: number;
	projectConfig?: string;
	autoEnableCodemode?: boolean;
}

async function disposeAllSubInstances(state: LazyMcpState): Promise<void> {
	for (const sub of state.subInstances.splice(0)) {
		state.resources.unregisterOwner(sub.ownerKey);
		for (const h of sub.shutdownHandlers) await h({}, {} as ExtensionContext);
	}
}

function mountSubInstance(
	pi: ExtensionAPI,
	state: LazyMcpState,
	targets: readonly McpServerEntry[],
	pool: HostMcpTransportPool,
	options: LazyMcpExtensionOptions,
) {
	const startHandlers: EventHandler[] = [];
	const instance: ActivatedSubInstance = {
		ownerKey: `sub-${randomUUID()}`,
		serverNames: new Set(targets.map((e) => e.name)),
		shutdownHandlers: [],
		beforeAgentStartHandlers: [],
	};
	createMcpExtension({
		...options,
		createTransport: pool.factoryForScope(state.scopeId),
		loadConfig: () => ({
			servers: [...targets],
			errors: [],
			...(state.projectConfig ? { projectConfig: state.projectConfig } : {}),
			...(state.autoEnableCodemode !== undefined ? { autoEnableCodemode: state.autoEnableCodemode } : {}),
		}),
	})(
		new Proxy(pi, {
			get(target, prop, receiver) {
				if (prop === "getMcpServers") return () => [];
				if (prop === "registerTool")
					return (def: ToolDefinition) =>
						state.resources.isResourceTool(def.name)
							? void state.resources.register(instance.ownerKey, def, instance.serverNames)
							: target.registerTool(def);
				if (prop === "on")
					return (ev: string, h: EventHandler) => {
						if (ev === "session_start") return void startHandlers.push(h);
						if (ev === "session_shutdown") return void instance.shutdownHandlers.push(h);
						if (ev === "before_agent_start") return void instance.beforeAgentStartHandlers.push(h);
						return target.on(ev as never, h as never);
					};
				if (prop === "registerCommand")
					return (name: string, cmd: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
						if (name !== "mcp") return target.registerCommand(name, cmd);
						instance.mcpCommand = (args, ctx) => cmd.handler(args, ctx as Parameters<McpCommandHandler>[1]);
						return undefined;
					};
				return Reflect.get(target, prop, receiver);
			},
		}),
	);
	return { instance, startHandlers };
}

async function activateLazyMcpServers(
	pi: ExtensionAPI,
	state: LazyMcpState,
	targets: readonly McpServerEntry[],
	ctx: ExtensionContext,
	pool: HostMcpTransportPool,
	options: LazyMcpExtensionOptions,
	signal?: AbortSignal,
): Promise<void> {
	const sig = state.aborts.signal(signal);
	if (sig.aborted) throw createLazyAbortError(sig);
	const toStart: McpServerEntry[] = [];
	const waiters: Promise<void>[] = [];
	for (const entry of targets) {
		const existing = state.inFlightActivations.get(entry.name);
		if (existing) waiters.push(existing);
		else if (state.lazyPending.delete(entry.name)) toStart.push(entry);
	}
	if (toStart.length > 0) {
		const { instance, startHandlers } = mountSubInstance(pi, state, toStart, pool, options);
		state.subInstances.push(instance);
		const act = runAbortableSubStart(state, instance, startHandlers, toStart, ctx, pool, sig);
		for (const entry of toStart) state.inFlightActivations.set(entry.name, act);
		waiters.push(act);
	}
	if (waiters.length > 0) {
		await raceWithAbort(Promise.all(waiters), sig);
		noteActivatedLazyServers(
			state.frozenPrompt,
			targets.map((entry) => entry.name),
		);
	}
}

function wrapMcpCommand(
	pi: ExtensionAPI,
	state: LazyMcpState,
	baseHandler: McpCommandHandler,
	pool: HostMcpTransportPool,
	options: LazyMcpExtensionOptions,
): McpCommandHandler {
	return async (args: string, ctx) => {
		const [action, serverName] = args.trim().split(/\s+/u).filter(Boolean);
		if (!action && ctx.mode !== "tui" && (state.lazyPending.size > 0 || state.subInstances.length > 0)) {
			const cmds = state.subInstances.flatMap((s) => (s.mcpCommand ? [s.mcpCommand] : []));
			return void (await formatCombinedMcpStatus(
				state.eagerServerCount,
				cmds,
				state.lazyPending,
				baseHandler,
				ctx,
			));
		}
		const wake = selectWakeTargetsForCommand(action, serverName, state.lazyPending);
		if (wake.length > 0) await activateLazyMcpServers(pi, state, wake, ctx, pool, options, ctx.signal);
		if (serverName) {
			const owner = state.subInstances.find((s) => s.serverNames.has(serverName));
			if (owner?.mcpCommand) return void (await owner.mcpCommand(args, ctx));
		} else if (action === "reconnect" && state.subInstances.length > 0) {
			if (state.eagerServerCount > 0) await baseHandler(args, ctx);
			for (const s of state.subInstances) if (s.mcpCommand) await s.mcpCommand(args, ctx);
			return;
		} else if (action && state.eagerServerCount === 0 && state.subInstances.length > 0) {
			const targetSub = state.subInstances.find((s) => Boolean(s.mcpCommand));
			if (targetSub?.mcpCommand) return void (await targetSub.mcpCommand(args, ctx));
		}
		await baseHandler(args, ctx);
	};
}

function createMainProxyPi(
	pi: ExtensionAPI,
	state: LazyMcpState,
	pool: HostMcpTransportPool,
	options: LazyMcpExtensionOptions,
): ExtensionAPI {
	return new Proxy(pi, {
		get(target, prop, receiver) {
			if (prop === "registerTool")
				return (def: ToolDefinition) =>
					state.resources.isResourceTool(def.name)
						? void state.resources.register("main", def, state.eagerServerNames)
						: target.registerTool(def);
			if (prop === "on")
				return (ev: string, h: EventHandler) =>
					ev !== "session_start"
						? target.on(ev as never, h as never)
						: target.on("session_start", async (e, ctx) => {
								state.unbindSessionScope?.();
								const sid = ctx.sessionManager?.getSessionId?.() ?? "";
								state.unbindSessionScope = sid ? pool.bindSessionScope(sid, state.scopeId) : undefined;
								state.unbindAbortHook?.();
								state.unbindAbortHook = pool.registerScopeAbortHook(state.scopeId, () =>
									state.aborts.abortAll(),
								);
								await disposeAllSubInstances(state);
								state.resources.unregisterOwner("main");
								state.desktopCompactor.clear();
								resetFrozenMcpPromptState(state.frozenPrompt);
								await pool.disposeScope(state.scopeId);
								await h(e, ctx);
							});
			if (prop === "registerCommand")
				return (name: string, cmd: Parameters<ExtensionAPI["registerCommand"]>[1]) =>
					name !== "mcp"
						? target.registerCommand(name, cmd)
						: target.registerCommand(name, {
								...cmd,
								handler: wrapMcpCommand(pi, state, cmd.handler, pool, options),
							});
			return Reflect.get(target, prop, receiver);
		},
	});
}

async function handleLazyToolCall(
	pi: ExtensionAPI,
	state: LazyMcpState,
	event: { toolName: string; input?: unknown },
	ctx: ExtensionContext,
	pool: HostMcpTransportPool,
	options: LazyMcpExtensionOptions,
): Promise<{ block: true; reason: string } | undefined> {
	if (ctx.signal?.aborted) return { block: true, reason: "Session aborted before MCP activation" };
	if (state.lazyPending.size === 0) return undefined;
	const policy = readLazyTurnGatePolicy(pi, ctx);
	if (policy && !isToolAllowedByPolicy(event.toolName, policy)) return undefined;
	const pending = [...state.lazyPending.values()];
	const base = stripPiPrefix(event.toolName.trim().toLowerCase());
	let matched: McpServerEntry[];
	if (base === TOOL_SEARCH_TOOL_NAME) {
		const rawQ =
			event.input && typeof event.input === "object" ? (event.input as { query?: unknown }).query : undefined;
		const q = typeof rawQ === "string" ? rawQ : "";
		if (policy && isToolSearchQueryBlocked(q, policy)) return undefined;
		matched = matchLazyServersForQuery(q, pending, pi, {
			allowWakeAllFallback: !hasActiveTurnGatePolicy(policy),
		});
	} else {
		matched = matchLazyServerForToolName(event.toolName, pending, event.input);
	}
	const targets = matched.filter((e) => isMcpServerAllowedByPolicy(e.name, policy));
	if (targets.length === 0) return undefined;
	try {
		await activateLazyMcpServers(pi, state, targets, ctx, pool, options, ctx.signal);
		return undefined;
	} catch (error) {
		if (isLazyAbortError(error) || ctx.signal?.aborted)
			return { block: true, reason: "Session aborted during MCP server activation" };
		throw error;
	}
}

function loadPartitionedConfig(
	baseLoadConfig: NonNullable<LazyMcpExtensionOptions["loadConfig"]>,
	state: LazyMcpState,
	ctx: ExtensionContext,
): LoadedMcpConfig {
	state.lazyPending.clear();
	state.inFlightActivations.clear();
	state.eagerServerNames.clear();
	const loaded = baseLoadConfig(ctx);
	state.projectConfig = loaded.projectConfig;
	state.autoEnableCodemode = loaded.autoEnableCodemode;
	const eager: McpServerEntry[] = [];
	for (const entry of loaded.servers) {
		if (isDeferredOnlyMcpServer(entry)) state.lazyPending.set(entry.name, entry);
		else {
			eager.push(entry);
			state.eagerServerNames.add(entry.name);
		}
	}
	state.eagerServerCount = eager.length;
	return { ...loaded, servers: eager };
}

function attachLazyHooks(
	pi: ExtensionAPI,
	state: LazyMcpState,
	pool: HostMcpTransportPool,
	options: LazyMcpExtensionOptions,
): void {
	pi.on("tool_call", async (ev, ctx) => {
		applyDesktopSnapshotDefaults(ev.toolName, ev.input);
		return handleLazyToolCall(pi, state, ev, ctx, pool, options);
	});
	pi.on("tool_result", (ev) => handleManagedDesktopToolResult(ev, state.desktopCompactor));
	const baseLoad = options.loadConfig;
	createMcpExtension({
		...options,
		createTransport: pool.factoryForScope(state.scopeId),
		loadConfig: baseLoad ? (ctx) => loadPartitionedConfig(baseLoad, state, ctx) : undefined,
	})(createMainProxyPi(pi, state, pool, options));
	pi.on("before_agent_start", (ev, ctx) =>
		mergeLazyBeforeAgentStart(pi, state.subInstances, state.lazyPending, ev, ctx, state.frozenPrompt),
	);
	pi.on("context", (ev) => buildMcpTailUpdateContext(state.frozenPrompt, ev.messages));
	pi.on("session_compact", () => resetFrozenMcpPromptState(state.frozenPrompt));
	pi.on("session_shutdown", async () => {
		state.aborts.abortAll("Session shutdown", true);
		state.unbindAbortHook?.();
		state.unbindSessionScope?.();
		state.unbindAbortHook = undefined;
		state.unbindSessionScope = undefined;
		state.lazyPending.clear();
		state.inFlightActivations.clear();
		state.desktopCompactor.clear();
		resetFrozenMcpPromptState(state.frozenPrompt);
		await disposeAllSubInstances(state);
		state.resources.unregisterOwner("main");
		await pool.disposeScope(state.scopeId);
	});
}

/** Lazy MCP wrapper: defers `deferred`-only servers, preserves scope/resources across sub-instances, reaps idle transports. */
export function createLazyMcpExtension(options: LazyMcpExtensionOptions = {}): ExtensionFactory {
	const pool =
		options.transportPool ??
		(options.createTransport
			? new HostMcpTransportPool({ baseFactory: options.createTransport })
			: hostMcpTransportPool);
	return (pi: ExtensionAPI) =>
		attachLazyHooks(
			pi,
			{
				scopeId: randomUUID(),
				lazyPending: new Map(),
				inFlightActivations: new Map(),
				subInstances: [],
				resources: new McpResourceToolAggregator(pi),
				desktopCompactor: new DesktopOutputCompactor(),
				eagerServerNames: new Set(),
				aborts: new LazyAbortScope(),
				frozenPrompt: createFrozenMcpPromptState(),
				eagerServerCount: 0,
			},
			pool,
			options,
		);
}
