import type { JsonRpcMessage, McpTransport, McpTransportSendOptions } from "@earendil-works/pi-mcp";
import { computePluginAvailability, PluginRegistryStore } from "../plugins/registry";
import { getHostSidecarSupervisor } from "../sidecars/viewers/session-tools";
import {
	AG_CITATIONS_MCP_SERVER_ID,
	AG_DATASET_MCP_SERVER_ID,
	CITATIONS_MCP_SERVER_ID,
	DATASET_MCP_SERVER_ID,
} from "../sidecars/viewers/viewer-mcp";
import {
	createSupervisorBridgeInvoker,
	createViewersMcpHandler,
	type JsonRpcRequest,
	type StdioViewerKind,
} from "../sidecars/viewers/viewers-mcp-stdio";
import type { LoadedMcpConfig, McpServerEntry } from "./sdk";

export const MANAGED_VIEWER_MCP_SOURCE = "drone-managed-viewer" as const;

const CITATIONS_SERVER_NAMES = new Set([
	AG_CITATIONS_MCP_SERVER_ID,
	CITATIONS_MCP_SERVER_ID,
	"citations_viewer",
]);
const DATASET_SERVER_NAMES = new Set([
	AG_DATASET_MCP_SERVER_ID,
	DATASET_MCP_SERVER_ID,
	"curated_dataset_viewer",
]);

function viewerKindForServerName(name: string): StdioViewerKind | null {
	const lower = name.trim().toLowerCase();
	if (CITATIONS_SERVER_NAMES.has(lower)) return "citations";
	if (DATASET_SERVER_NAMES.has(lower)) return "dataset";
	return null;
}

export function isManagedViewerMcpEntry(entry: McpServerEntry): boolean {
	return (entry as unknown as { readonly source?: unknown }).source === MANAGED_VIEWER_MCP_SOURCE;
}

function hasEnabledViewerPlugin(agentDir: string, cwd: string | undefined, viewer: StdioViewerKind): boolean {
	const ownerPluginKey = viewer === "citations" ? "builtin:literature" : "builtin:compute";
	let plugins: ReturnType<PluginRegistryStore["read"]>["plugins"];
	try {
		plugins = new PluginRegistryStore(agentDir).read().plugins;
	} catch {
		return false;
	}
	return plugins.some((rec) => {
		if (!computePluginAvailability(rec, { cwd }).enabledInProject) return false;
		if (rec.pluginKey === ownerPluginKey) return true;
		return rec.manifest.sidecars.some((s) => s.id === viewer);
	});
}

function hasConfiguredViewerServer(servers: readonly McpServerEntry[], viewer: StdioViewerKind): boolean {
	const names = viewer === "citations" ? CITATIONS_SERVER_NAMES : DATASET_SERVER_NAMES;
	return servers.some((s) => names.has(s.name.trim().toLowerCase()));
}

function makeManagedViewerEntry(name: string, description: string): McpServerEntry {
	return {
		name,
		scope: "user",
		source: MANAGED_VIEWER_MCP_SOURCE,
		config: {
			command: process.execPath,
			args: [],
			exposure: "deferred",
			description,
		},
	} as unknown as McpServerEntry;
}

/**
 * In-memory Pi-native MCP server injector for `scientific-literature_citations_viewer_mcp` and
 * `scientific-literature_dataset_viewer`. Never mutates `~/.pi/agent/mcp.json`; activates only when
 * a host `SidecarSupervisor` is registered and the corresponding viewer plugin is enabled in `cwd`.
 */
export function mergeManagedScienceViewerMcpServers(
	config: LoadedMcpConfig,
	agentDir: string,
	cwd?: string,
): LoadedMcpConfig {
	if (!getHostSidecarSupervisor(agentDir)) return config;
	const added: McpServerEntry[] = [];
	if (
		!hasConfiguredViewerServer(config.servers, "citations") &&
		hasEnabledViewerPlugin(agentDir, cwd, "citations")
	) {
		added.push(
			makeManagedViewerEntry(
				AG_CITATIONS_MCP_SERVER_ID,
				"Interactive Citations Viewer (load_audit, get_state; supports disk paths and offline PDF.js)",
			),
		);
	}
	if (
		!hasConfiguredViewerServer(config.servers, "dataset") &&
		hasEnabledViewerPlugin(agentDir, cwd, "dataset")
	) {
		added.push(
			makeManagedViewerEntry(
				AG_DATASET_MCP_SERVER_ID,
				"Interactive Curated Dataset Viewer (open_run, update_run, set_view, get_progress, get_state, clear_run)",
			),
		);
	}
	return added.length > 0 ? { ...config, servers: [...config.servers, ...added] } : config;
}

/**
 * Creates an in-process Pi `McpTransport` backed directly by `createViewersMcpHandler` and
 * `createSupervisorBridgeInvoker` (zero subprocess spawn, full JSON-RPC 2.0 MCP fidelity,
 * same-origin loopback URLs bound to the active session).
 */
export function createManagedViewerMcpTransport(
	entry: McpServerEntry,
	agentDir: string,
	cwd: string,
	sessionId?: string,
): McpTransport | null {
	if (!isManagedViewerMcpEntry(entry)) return null;
	const viewer = viewerKindForServerName(entry.name);
	if (!viewer) return null;
	const supervisor = getHostSidecarSupervisor(agentDir);
	if (!supervisor) {
		throw new Error(`SidecarSupervisor is not registered for managed viewer MCP "${entry.name}"`);
	}
	const handler = createViewersMcpHandler({
		viewer,
		invoke: createSupervisorBridgeInvoker(supervisor, {
			viewer,
			cwd,
			...(sessionId ? { sessionId } : {}),
		}),
	});
	const messageListeners = new Set<(msg: JsonRpcMessage) => void>();
	const errorListeners = new Set<(err: Error) => void>();
	const closeListeners = new Set<() => void>();
	let closed = false;

	return {
		start: async () => {
			if (closed) throw new Error(`Managed viewer MCP transport "${entry.name}" already closed`);
		},
		send: async (message: JsonRpcMessage, options?: McpTransportSendOptions) => {
			if (closed || options?.signal?.aborted) return;
			const req = message as unknown as JsonRpcRequest;
			if (!req || typeof req.method !== "string") return;
			try {
				const res = await handler(req);
				if (closed || options?.signal?.aborted || !res) return;
				queueMicrotask(() => {
					if (closed || options?.signal?.aborted) return;
					for (const fn of [...messageListeners]) fn(res as unknown as JsonRpcMessage);
				});
			} catch (err) {
				const normalized = err instanceof Error ? err : new Error(String(err));
				for (const fn of [...errorListeners]) fn(normalized);
			}
		},
		close: async () => {
			if (closed) return;
			closed = true;
			for (const fn of [...closeListeners]) fn();
			closeListeners.clear();
			messageListeners.clear();
			errorListeners.clear();
		},
		onMessage: (fn) => {
			messageListeners.add(fn);
			return () => messageListeners.delete(fn);
		},
		onError: (fn) => {
			errorListeners.add(fn);
			return () => errorListeners.delete(fn);
		},
		onClose: (fn) => {
			if (closed) return () => undefined;
			closeListeners.add(fn);
			return () => closeListeners.delete(fn);
		},
	};
}
