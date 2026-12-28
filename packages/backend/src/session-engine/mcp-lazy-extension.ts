import { randomUUID } from "node:crypto";
import {
	hasActiveTurnGatePolicy,
	isMcpServerAllowedByPolicy,
	isToolAllowedByPolicy,
	isToolSearchQueryBlocked,
	stripPiPrefix,
	TURN_GATE_POLICY_CHANNEL,
	type TurnGatePolicy,
	type TurnGatePolicyRequest,
} from "@gyoungwe/drone-contracts";
import {
	ensureToolSearchActive,
	filterServersSectionByPolicy,
	formatCombinedMcpStatus,
	isDeferredOnlyMcpServer,
	MCP_SERVERS_SECTION_KEY,
	matchLazyServerForToolName,
	matchLazyServersForQuery,
	mergeLazyServersSection,
	mergeServersSectionText,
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

export { isDeferredOnlyMcpServer } from "./mcp-lazy-matching";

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
	eagerServerCount: number;
	projectConfig?: string;
	autoEnableCodemode?: boolean;
}

async function disposeAllSubInstances(state: LazyMcpState): Promise<void> {
	for (const sub of state.subInstances.splice(0)) {
		state.resources.unregisterOwner(sub.ownerKey);
		for (const handler of sub.shutdownHandlers) await handler({}, {} as ExtensionContext);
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
		ownerKey: `sub-${randomUUID()}`,
		serverNames: new Set(targets.map((entry) => entry.name)),
		shutdownHandlers: [],
		beforeAgentStartHandlers: [],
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
			if (prop === "registerTool") {
				return (def: ToolDefinition) => {
					if (state.resources.isResourceTool(def.name)) {
						state.resources.register(instance.ownerKey, def, instance.serverNames);
						return undefined;
					}
					return target.registerTool(def);
				};
			}
			if (prop === "on") {
				return (eventName: string, handler: EventHandler) => {
					if (eventName === "session_start") return void startHandlers.push(handler);
					if (eventName === "session_shutdown") return void instance.shutdownHandlers.push(handler);
					if (eventName === "before_agent_start") return void instance.beforeAgentStartHandlers.push(handler);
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
				state.resources.unregisterOwner(instance.ownerKey);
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
			const subCmds = state.subInstances.flatMap((s) => (s.mcpCommand ? [s.mcpCommand] : []));
			await formatCombinedMcpStatus(state.eagerServerCount, subCmds, state.lazyPending, baseHandler, ctx);
			return;
		}
		const wakeTargets = selectWakeTargetsForCommand(action, serverName, state.lazyPending);
		if (wakeTargets.length > 0) await activateLazyMcpServers(pi, state, wakeTargets, ctx, pool, options);
		if (serverName) {
			const owner = state.subInstances.find((sub) => sub.serverNames.has(serverName));
			if (owner?.mcpCommand) return void (await owner.mcpCommand(args, ctx));
		} else if (action === "reconnect" && state.subInstances.length > 0) {
			if (state.eagerServerCount > 0) await baseHandler(args, ctx);
			for (const sub of state.subInstances) if (sub.mcpCommand) await sub.mcpCommand(args, ctx);
			return;
		} else if (action && state.eagerServerCount === 0 && state.subInstances.length > 0) {
			const targetSub = state.subInstances.find((sub) => Boolean(sub.mcpCommand));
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
			if (prop === "registerTool") {
				return (def: ToolDefinition) => {
					if (state.resources.isResourceTool(def.name)) {
						state.resources.register("main", def, state.eagerServerNames);
						return undefined;
					}
					return target.registerTool(def);
				};
			}
			if (prop === "on") {
				return (eventName: string, handler: EventHandler) => {
					if (eventName === "session_start") {
						return target.on("session_start", async (ev, ctx) => {
							await disposeAllSubInstances(state);
							state.resources.unregisterOwner("main");
							state.desktopCompactor.clear();
							await pool.disposeScope(state.scopeId);
							await handler(ev, ctx);
						});
					}
					return target.on(eventName as never, handler as never);
				};
			}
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
}

function readLazyGatePolicy(pi: ExtensionAPI, ctx: ExtensionContext): TurnGatePolicy | undefined {
	const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
	if (!sessionId || typeof pi.events?.emit !== "function") return undefined;
	const gateReq: TurnGatePolicyRequest = { v: 1, sessionId };
	pi.events.emit(TURN_GATE_POLICY_CHANNEL, gateReq);
	return gateReq.policy;
}

async function handleLazyToolCall(
	pi: ExtensionAPI,
	state: LazyMcpState,
	event: { toolName: string; input?: unknown },
	ctx: ExtensionContext,
	pool: HostMcpTransportPool,
	options: LazyMcpExtensionOptions,
): Promise<void> {
	if (state.lazyPending.size === 0) return;
	const policy = readLazyGatePolicy(pi, ctx);
	if (policy && !isToolAllowedByPolicy(event.toolName, policy)) return;
	const allPending = [...state.lazyPending.values()];
	const baseName = stripPiPrefix(event.toolName.trim().toLowerCase());
	let matched: McpServerEntry[];
	if (baseName === TOOL_SEARCH_TOOL_NAME) {
		const rawQuery =
			event.input && typeof event.input === "object" ? (event.input as { query?: unknown }).query : undefined;
		const queryStr = typeof rawQuery === "string" ? rawQuery : "";
		if (policy && isToolSearchQueryBlocked(queryStr, policy)) return;
		const allowWakeAllFallback = !hasActiveTurnGatePolicy(policy);
		matched = matchLazyServersForQuery(queryStr, allPending, pi, { allowWakeAllFallback });
	} else {
		matched = matchLazyServerForToolName(event.toolName, allPending, event.input);
	}
	const targets = matched.filter((entry) => isMcpServerAllowedByPolicy(entry.name, policy));
	if (targets.length > 0) await activateLazyMcpServers(pi, state, targets, ctx, pool, options);
}

function attachLazyHooks(
	pi: ExtensionAPI,
	state: LazyMcpState,
	pool: HostMcpTransportPool,
	options: LazyMcpExtensionOptions,
): void {
	pi.on("tool_call", async (event, ctx) => {
		applyDesktopSnapshotDefaults(event.toolName, event.input);
		await handleLazyToolCall(pi, state, event, ctx, pool, options);
	});
	pi.on("tool_result", (event) => handleManagedDesktopToolResult(event, state.desktopCompactor));

	const baseLoadConfig = options.loadConfig;
	const innerFactory = createMcpExtension({
		...options,
		createTransport: pool.factoryForScope(state.scopeId),
		loadConfig: baseLoadConfig
			? (ctx: ExtensionContext): LoadedMcpConfig => {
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
			: undefined,
	});
	innerFactory(createMainProxyPi(pi, state, pool, options));

	pi.on("before_agent_start", async (event, ctx) => {
		const policy = readLazyGatePolicy(pi, ctx);
		const sections = event.systemPromptOptions.sections;
		let merged = sections[MCP_SERVERS_SECTION_KEY];
		for (const sub of state.subInstances) {
			const subSections: Record<string, string> =
				sections.codemode !== undefined ? { codemode: sections.codemode } : {};
			const subEvent = {
				...event,
				systemPromptOptions: { ...event.systemPromptOptions, sections: subSections },
			};
			for (const handler of sub.beforeAgentStartHandlers) await handler(subEvent, ctx);
			merged = mergeServersSectionText(merged, subSections[MCP_SERVERS_SECTION_KEY]);
		}
		if (state.lazyPending.size > 0) {
			const allowedPending = [...state.lazyPending.values()].filter((entry) =>
				isMcpServerAllowedByPolicy(entry.name, policy),
			);
			if (allowedPending.length > 0) {
				if (isToolAllowedByPolicy(TOOL_SEARCH_TOOL_NAME, policy)) ensureToolSearchActive(pi);
				merged = mergeLazyServersSection(merged, allowedPending);
			}
		}
		if (policy) {
			merged = filterServersSectionByPolicy(merged, (srv) => isMcpServerAllowedByPolicy(srv, policy));
		}
		if (merged) sections[MCP_SERVERS_SECTION_KEY] = merged;
		else delete sections[MCP_SERVERS_SECTION_KEY];
	});

	pi.on("session_shutdown", async () => {
		state.lazyPending.clear();
		state.inFlightActivations.clear();
		state.desktopCompactor.clear();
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

	return (pi: ExtensionAPI) => {
		const state: LazyMcpState = {
			scopeId: randomUUID(),
			lazyPending: new Map(),
			inFlightActivations: new Map(),
			subInstances: [],
			resources: new McpResourceToolAggregator(pi),
			desktopCompactor: new DesktopOutputCompactor(),
			eagerServerNames: new Set(),
			eagerServerCount: 0,
		};
		attachLazyHooks(pi, state, pool, options);
	};
}
