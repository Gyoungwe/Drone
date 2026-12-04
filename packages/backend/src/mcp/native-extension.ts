import type { McpServerRuntimeStatus, McpServerStatus, McpStatus } from "@drone/shared";
import {
	createMcpExtension,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type InlineExtension,
	type McpExposure,
	type McpExtensionOptions,
	type ToolDefinition,
} from "../session-engine/sdk";
import { loadNativeMcpConfig } from "./native-config";
import { mcpNamespaceKey } from "./policy-extension";

export { loadNativeMcpConfig } from "./native-config";

/** Host event channel carrying normalized native MCP runtime status snapshots. */
export const MCP_STATUS_EVENT = "drone:mcp/status/v1";

export interface NativeMcpExtensionOptions extends Omit<McpExtensionOptions, "loadConfig"> {
	readonly agentDir?: string;
	/** Default tool exposure when omitted in `mcp.json` (Drone defaults to `"deferred"` for `tool_search`). */
	readonly defaultExposure?: McpExposure;
	/** Optional direct callback for status updates in addition to emitting `MCP_STATUS_EVENT`. */
	readonly onStatus?: (cwd: string, status: McpStatus) => void;
}

const RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

interface TrackedServer {
	name: string;
	namespace: string;
	status: McpServerRuntimeStatus;
	disabled: boolean;
	tools: Set<string>;
	directTools: Set<string>;
	blockedReason?: string;
}

function buildStatusSnapshot(tracked: ReadonlyMap<string, TrackedServer>, hasResources: boolean): McpStatus {
	const servers: McpServerStatus[] = [];
	let totalTools = 0;
	let connectedCount = 0;
	let disabledCount = 0;
	for (const server of tracked.values()) {
		const toolCount = server.tools.size;
		const directToolCount = server.directTools.size;
		totalTools += toolCount;
		if (server.status === "connected") connectedCount += 1;
		if (server.disabled) disabledCount += 1;
		servers.push({
			name: server.name,
			status: server.status,
			toolCount,
			...(directToolCount > 0 ? { directToolCount } : {}),
			disabled: server.disabled,
			...(server.blockedReason ? { blockedReason: server.blockedReason } : {}),
		});
	}
	return {
		version: 1,
		servers,
		totalTools,
		totalResources: hasResources ? 1 : 0,
		connectedCount,
		disabledCount,
		runtime: "running",
	};
}

function applyProblemNotice(message: string, tracked: Map<string, TrackedServer>): boolean {
	if (!message.startsWith("MCP servers need attention:")) return false;
	let changed = false;
	for (const line of message.split("\n")) {
		const match = /^([A-Za-z0-9_-]+):\s+(needs sign-in|failed\b)/u.exec(line.trim());
		if (!match) continue;
		const [, name, kind] = match;
		const server = name ? tracked.get(name) : undefined;
		if (!server || server.disabled) continue;
		const nextStatus: McpServerRuntimeStatus = kind === "needs sign-in" ? "needs-auth" : "failed";
		if (server.status !== nextStatus) {
			server.status = nextStatus;
			changed = true;
		}
	}
	return changed;
}

/**
 * Drone host wrapper around Pi 1.7's native `createMcpExtension`.
 * Defaults omitted `exposure` to `"deferred"` (matching `tool_search`), respects project trust,
 * normalizes legacy `mcp.json` fields in memory, and publishes live `McpStatus` snapshots.
 */
export function createNativeMcpExtension(options: NativeMcpExtensionOptions = {}): InlineExtension {
	return (pi) => {
		const tracked = new Map<string, TrackedServer>();
		let currentCwd = "";
		let hasResources = false;
		let emitScheduled = false;

		const publishNow = () => {
			emitScheduled = false;
			const snapshot = buildStatusSnapshot(tracked, hasResources);
			pi.events.emit(MCP_STATUS_EVENT, snapshot);
			if (currentCwd) options.onStatus?.(currentCwd, snapshot);
		};
		const schedulePublish = () => {
			if (emitScheduled) return;
			emitScheduled = true;
			queueMicrotask(publishNow);
		};

		const findOwner = (toolName: string): TrackedServer | undefined => {
			let best: TrackedServer | undefined;
			for (const server of tracked.values()) {
				const prefix = `mcp__${server.namespace}__`;
				if (toolName.startsWith(prefix) && (!best || server.namespace.length > best.namespace.length)) {
					best = server;
				}
			}
			return best;
		};

		const wrapContext = <T extends ExtensionContext>(ctx: T): T => {
			const ui = ctx.ui;
			if (!ui) return ctx;
			const wrappedUi = new Proxy(ui, {
				get(target, prop, receiver) {
					if (prop === "notify") {
						return (message: string, level?: "info" | "warning" | "error") => {
							if (applyProblemNotice(message, tracked)) schedulePublish();
							return target.notify(message, level);
						};
					}
					return Reflect.get(target, prop, receiver);
				},
			});
			return new Proxy(ctx, {
				get(target, prop, receiver) {
					if (prop === "ui") return wrappedUi;
					return Reflect.get(target, prop, receiver);
				},
			});
		};

		const wrappedPi = new Proxy(pi, {
			get(target, prop, receiver) {
				if (prop === "registerTool") {
					return (definition: ToolDefinition) => {
						if (RESOURCE_TOOLS.has(definition.name)) {
							const nextResources = definition.exposure !== "hidden";
							if (nextResources !== hasResources) {
								hasResources = nextResources;
								schedulePublish();
							}
						} else if (definition.name.startsWith("mcp__")) {
							const owner = findOwner(definition.name);
							if (owner) {
								if (definition.exposure === "hidden") {
									owner.tools.delete(definition.name);
									owner.directTools.delete(definition.name);
								} else {
									owner.tools.add(definition.name);
									if (definition.exposure === "direct") owner.directTools.add(definition.name);
									else owner.directTools.delete(definition.name);
									if (!owner.disabled) owner.status = "connected";
								}
								schedulePublish();
							}
						}
						return target.registerTool(definition);
					};
				}
				if (prop === "on") {
					return (event: string, handler: (ev: unknown, ctx: ExtensionContext) => unknown) => {
						return (target.on as (e: string, h: (ev: unknown, ctx: ExtensionContext) => unknown) => void)(
							event,
							(ev, ctx) => handler(ev, wrapContext(ctx)),
						);
					};
				}
				return Reflect.get(target, prop, receiver);
			},
		}) as ExtensionAPI;

		const { agentDir: configuredAgentDir, defaultExposure, onStatus: _onStatus, ...mcpOptions } = options;
		const factory = createMcpExtension({
			...mcpOptions,
			loadConfig: (ctx) => {
				currentCwd = ctx.cwd;
				const { loaded, blockedProjectServers } = loadNativeMcpConfig({
					agentDir: configuredAgentDir ?? getAgentDir(),
					cwd: ctx.cwd,
					projectTrusted: ctx.isProjectTrusted(),
					defaultExposure,
				});
				tracked.clear();
				hasResources = false;
				for (const entry of loaded.servers) {
					const disabled = entry.config.enabled === false;
					tracked.set(entry.name, {
						name: entry.name,
						namespace: mcpNamespaceKey(entry.name),
						status: disabled ? "disabled" : "not-connected",
						disabled,
						tools: new Set(),
						directTools: new Set(),
					});
				}
				for (const name of blockedProjectServers) {
					if (tracked.has(name)) continue;
					tracked.set(name, {
						name,
						namespace: mcpNamespaceKey(name),
						status: "blocked",
						disabled: false,
						tools: new Set(),
						directTools: new Set(),
						blockedReason: "project server requires trust",
					});
				}
				schedulePublish();
				return loaded;
			},
		});
		factory(wrappedPi);
	};
}
