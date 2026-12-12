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
