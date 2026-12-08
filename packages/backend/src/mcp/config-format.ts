import type { McpRuntimeState, McpStatus } from "@drone/shared";
import type { RawServer } from "./remove-server";

export function emptyStatus(runtime?: McpRuntimeState): McpStatus {
	return {
		version: 1,
		servers: [],
		totalTools: 0,
		totalResources: 0,
		connectedCount: 0,
		disabledCount: 0,
		...(runtime ? { runtime } : {}),
	};
}

/**
 * Explicit enabled-state of one raw entry: Pi's `mcp.json` uses `enabled: false` (and honours
 * legacy `disabled: true`); legacy adapter files use `disabled: true`.
 */
export function rawServerDisabled(server: RawServer, piFormat: boolean): boolean | undefined {
	if (piFormat) {
		if (server.enabled === false) return true;
		if (server.disabled === true) return true;
		if (server.enabled === true) return false;
		return undefined;
	}
	if (server.disabled === true) return true;
	if (server.disabled === false) return false;
	return undefined;
}

/** Copy of `server` with its enabled-state written in the dialect pi-mcp-adapter honours for that file. */
export function withServerEnabled(server: RawServer, enabled: boolean, piFormat: boolean): RawServer {
	const next = { ...server };
	if (piFormat) {
		// Pi format: `disabled` is not a Pi field (the adapter ignores it), so never keep it.
		delete next.disabled;
		if (enabled) delete next.enabled;
		else next.enabled = false;
		return next;
	}
	if (enabled) delete next.disabled;
	else next.disabled = true;
	return next;
}

/** Rewrite legacy `disabled` and redundant `transport`/`httpTransport` flags in Pi `mcp.json`. */
export function normalizeLegacyPiServers(servers: Record<string, unknown>): boolean {
	let changed = false;
	for (const [name, raw] of Object.entries(servers)) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		let server = raw as RawServer;
		let dirty = false;
		if (Object.hasOwn(server, "disabled")) {
			server = withServerEnabled(server, rawServerDisabled(server, true) !== true, true);
			dirty = true;
		}
		if (
			(typeof server.url === "string" || typeof server.command === "string") &&
			(Object.hasOwn(server, "transport") || Object.hasOwn(server, "httpTransport"))
		) {
			const { transport: _t, httpTransport: _ht, ...rest } = server;
			server = rest;
			dirty = true;
		}
		if (dirty) {
			servers[name] = server;
			changed = true;
		}
	}
	return changed;
}

export interface McpStatusLogLine {
	level: "info" | "warn";
	message: string;
	data: Record<string, unknown>;
}

/** Describe server state transitions between two runtime snapshots for main.log. */
export function describeMcpStatusChange(
	previous: McpStatus | undefined,
	next: McpStatus,
): McpStatusLogLine[] {
	const lines: McpStatusLogLine[] = [];
	const before = new Map((previous?.servers ?? []).map((server) => [server.name, server]));
	for (const server of next.servers) {
		const prior = before.get(server.name);
		if (prior && prior.status === server.status && prior.toolCount === server.toolCount) continue;
		const data: Record<string, unknown> = {
			server: server.name,
			status: server.status,
			tools: server.toolCount,
		};
		if (server.blockedReason) data.reason = server.blockedReason;
		if (server.status === "failed" || server.status === "needs-auth" || server.status === "blocked") {
			lines.push({ level: "warn", message: `MCP server ${server.status}`, data });
		} else if (server.status === "connected" || server.status === "cached") {
			lines.push({ level: "info", message: "MCP server ready", data });
		} else {
			lines.push({ level: "info", message: `MCP server ${server.status}`, data });
		}
	}
	for (const name of before.keys()) {
		if (!next.servers.some((server) => server.name === name))
			lines.push({ level: "info", message: "MCP server removed", data: { server: name } });
	}
	if (
		!previous ||
		previous.totalTools !== next.totalTools ||
		previous.connectedCount !== next.connectedCount
	) {
		lines.push({
			level: "info",
			message: "MCP runtime status",
			data: {
				servers: next.servers.length,
				connected: next.connectedCount,
				disabled: next.disabledCount,
				tools: next.totalTools,
			},
		});
	}
	return lines;
}

export function mergeServer(base: RawServer | undefined, next: RawServer): RawServer {
	const merged = { ...base, ...next };
	if (typeof next.command === "string") {
		delete merged.url;
		delete merged.socket;
	} else if (typeof next.url === "string") {
		delete merged.command;
		delete merged.socket;
	} else if (typeof next.socket === "string") {
		delete merged.command;
		delete merged.url;
	}
	return merged;
}
