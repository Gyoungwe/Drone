import { existsSync } from "node:fs";
import { join } from "node:path";
import { stripBom } from "@gyoungwe/drone-contracts";
import { atomicWriteFileSync } from "../atomic-write";
import { JsonStore } from "../json-store";
import { normalizeLegacyPiServers } from "../mcp/config-format";
import { assertGlobalMcpWrite, assertProjectMcpWrite } from "./mcp-write-guard";

export type McpJsonTarget =
	| { readonly scope: "global"; readonly agentDir: string }
	| {
			readonly scope: "project";
			readonly agentDir: string;
			readonly cwd: string;
			readonly projectTrusted: boolean;
	  };

export type McpDoc = Record<string, unknown>;
export type McpServerRecord = Record<string, unknown>;

const OVERRIDE_ONLY_KEYS = new Set(["enabled", "exposure", "toolExposure"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reject non-object JSON roots and malformed `mcpServers` instead of silently wiping user configs. */
export function parseMcpJsonStrict(raw: string, path: string): McpDoc {
	const parsed: unknown = JSON.parse(stripBom(raw));
	if (!isPlainObject(parsed)) {
		throw new Error(`${path}: MCP config root must be a JSON object`);
	}
	if (parsed.mcpServers !== undefined && !isPlainObject(parsed.mcpServers)) {
		throw new Error(`${path}: "mcpServers" must be a JSON object`);
	}
	if (parsed["mcp-servers"] !== undefined && !isPlainObject(parsed["mcp-servers"])) {
		throw new Error(`${path}: "mcp-servers" must be a JSON object`);
	}
	return parsed;
}

export const UNTRUSTED_PROJECT_MCP_ERROR = "Project must be trusted before writing .pi/mcp.json";

export function trustedProjectMcpTarget(
	agentDir: string,
	cwd: string,
	projectTrusted: boolean,
	createError: (message: string) => Error = (message) => new Error(message),
): McpJsonTarget {
	if (!projectTrusted) throw createError(UNTRUSTED_PROJECT_MCP_ERROR);
	return { scope: "project", agentDir, cwd, projectTrusted: true };
}

export function resolveMcpJsonPath(target: McpJsonTarget): string {
	if (target.scope === "project") {
		if (!target.projectTrusted) throw new Error(UNTRUSTED_PROJECT_MCP_ERROR);
		return join(target.cwd, ".pi", "mcp.json");
	}
	return join(target.agentDir, "mcp.json");
}

export function assertMcpJsonTarget(target: McpJsonTarget): string {
	const filePath = resolveMcpJsonPath(target);
	if (target.scope === "global") {
		assertGlobalMcpWrite(filePath, { agentDir: target.agentDir, cwd: target.agentDir });
	} else {
		assertProjectMcpWrite(filePath, { agentDir: target.agentDir, cwd: target.cwd });
	}
	return filePath;
}

export function createMcpJsonStore(filePath: string): JsonStore<McpDoc> {
	return new JsonStore<McpDoc>({
		path: filePath,
		storageId: "agent-mcp",
		defaultValue: () => ({ mcpServers: {} }),
		mode: 0o600,
		parse: (raw) => parseMcpJsonStrict(raw, filePath),
	});
}

export function extractMcpServers(doc: McpDoc): {
	key: "mcpServers" | "mcp-servers";
	servers: McpServerRecord;
} {
	const key = doc["mcp-servers"] !== undefined && doc.mcpServers === undefined ? "mcp-servers" : "mcpServers";
	const raw = doc[key];
	const servers = isPlainObject(raw) ? { ...raw } : {};
	return { key, servers };
}

function isOverrideStub(entry: McpServerRecord): boolean {
	if ("command" in entry || "url" in entry || "type" in entry) return false;
	const keys = Object.keys(entry);
	return keys.length === 0 || keys.every((k) => OVERRIDE_ONLY_KEYS.has(k));
}

function applyToggleToServers(
	servers: McpServerRecord,
	name: string,
	enabled: boolean,
	override: boolean,
	filePath: string,
): McpServerRecord {
	const current = servers[name];
	let nextEntry: McpServerRecord;
	if (current === undefined) {
		if (!override) throw new Error(`${filePath} does not define MCP server "${name}"`);
		nextEntry = {};
	} else if (isPlainObject(current)) {
		nextEntry = { ...current };
	} else {
		throw new Error(`${filePath} has invalid MCP server entry "${name}"`);
	}
	const keepDefaults = isOverrideStub(nextEntry);
	if (enabled && !keepDefaults) delete nextEntry.enabled;
	else nextEntry.enabled = enabled;
	return { ...servers, [name]: nextEntry };
}

/**
 * Single safe async writer for `<agentDir>/mcp.json` and trusted `<cwd>/.pi/mcp.json`.
 * Uses JsonStore per-path lock + stripBom + symlink guard before read and before rename + 0o600 atomic write.
 */
export async function updateMcpJson(
	target: McpJsonTarget,
	mutator: (servers: McpServerRecord, doc: McpDoc) => McpServerRecord | undefined,
): Promise<{ path: string; doc: McpDoc }> {
	const filePath = assertMcpJsonTarget(target);
	const store = createMcpJsonStore(filePath);
	return store.updateChecked(
		(draft) => {
			const { key, servers } = extractMcpServers(draft);
			const nextServers = mutator(servers, draft);
			if (!nextServers) return draft;
			normalizeLegacyPiServers(nextServers);
			return { ...draft, [key]: nextServers };
		},
		{
			check: async () => {
				assertMcpJsonTarget(target);
			},
			readBack: async (written) => ({ path: filePath, doc: written }),
		},
	);
}

/** Synchronous counterpart sharing the same parser, symlink guard, and 0o600 atomic write. */
export function updateMcpJsonSync(
	target: McpJsonTarget,
	mutator: (servers: McpServerRecord, doc: McpDoc) => McpServerRecord | undefined,
): { path: string; doc: McpDoc } {
	const filePath = assertMcpJsonTarget(target);
	const store = createMcpJsonStore(filePath);
	const draft = store.readStrictSync();
	assertMcpJsonTarget(target);
	const { key, servers } = extractMcpServers(draft);
	const nextServers = mutator(servers, draft);
	if (!nextServers) return { path: filePath, doc: draft };
	normalizeLegacyPiServers(nextServers);
	const nextDoc: McpDoc = { ...draft, [key]: nextServers };
	atomicWriteFileSync(filePath, `${JSON.stringify(nextDoc, null, 2)}\n`, {
		mode: 0o600,
		beforeCommit: () => {
			assertMcpJsonTarget(target);
		},
	});
	return { path: filePath, doc: nextDoc };
}

export async function readMcpJsonStrict(target: McpJsonTarget): Promise<McpDoc> {
	const filePath = assertMcpJsonTarget(target);
	return createMcpJsonStore(filePath).readStrict();
}

export async function upsertMcpServerInJson(
	target: McpJsonTarget,
	name: string,
	entryConfig: McpServerRecord,
): Promise<string> {
	const { path } = await updateMcpJson(target, (servers) => ({
		...servers,
		[name]: entryConfig,
	}));
	return path;
}

export async function removeMcpServerInJson(
	target: McpJsonTarget,
	name: string,
): Promise<{ removed: boolean; previous?: McpServerRecord; path: string }> {
	const filePath = assertMcpJsonTarget(target);
	if (!existsSync(filePath)) return { removed: false, path: filePath };
	let removed = false;
	let previous: McpServerRecord | undefined;
	await updateMcpJson(target, (servers) => {
		if (!Object.hasOwn(servers, name)) return undefined;
		const existing = servers[name];
		if (isPlainObject(existing)) previous = existing;
		const next = { ...servers };
		delete next[name];
		removed = true;
		return next;
	});
	return { removed, ...(previous ? { previous } : {}), path: filePath };
}

export function removeMcpServerInJsonSync(
	target: McpJsonTarget,
	name: string,
): { removed: boolean; previous?: McpServerRecord; path: string } {
	const filePath = assertMcpJsonTarget(target);
	if (!existsSync(filePath)) return { removed: false, path: filePath };
	let removed = false;
	let previous: McpServerRecord | undefined;
	updateMcpJsonSync(target, (servers) => {
		if (!Object.hasOwn(servers, name)) return undefined;
		const existing = servers[name];
		if (isPlainObject(existing)) previous = existing;
		const next = { ...servers };
		delete next[name];
		removed = true;
		return next;
	});
	return { removed, ...(previous ? { previous } : {}), path: filePath };
}

export function toggleMcpServerInJsonSync(
	target: McpJsonTarget,
	name: string,
	enabled: boolean,
	options?: { override?: boolean },
): string {
	const filePath = assertMcpJsonTarget(target);
	updateMcpJsonSync(target, (servers) =>
		applyToggleToServers(servers, name, enabled, Boolean(options?.override), filePath),
	);
	return filePath;
}

function mcpNamespacePrefix(name: string): string {
	return `mcp__${name.replaceAll("-", "_")}|`;
}

function pruneOAuthStates(
	states: Record<string, unknown>,
	serverName: string,
	serverUrl?: string,
): { changed: boolean; next: Record<string, unknown> } {
	const next = { ...states };
	let changed = false;
	const prefix = mcpNamespacePrefix(serverName);
	if (serverUrl) {
		try {
			const normalizedUrl = String(new URL(serverUrl));
			for (const key of [`${prefix}${normalizedUrl}`, normalizedUrl]) {
				if (Object.hasOwn(next, key)) {
					delete next[key];
					changed = true;
				}
			}
		} catch {
			// Ignore malformed historical URLs and still clean by namespace prefix below.
		}
	}
	for (const key of Object.keys(next)) {
		if (key.startsWith(prefix)) {
			delete next[key];
			changed = true;
		}
	}
	return { changed, next };
}

function createOAuthStore(agentDir: string): { path: string; store: JsonStore<Record<string, unknown>> } {
	const authPath = join(agentDir, "mcp-auth.json");
	const store = new JsonStore<Record<string, unknown>>({
		path: authPath,
		storageId: "agent-mcp",
		defaultValue: () => ({}),
		mode: 0o600,
		parse: (raw) => {
			const parsed: unknown = JSON.parse(stripBom(raw));
			if (!isPlainObject(parsed)) throw new Error(`${authPath}: expected JSON object`);
			return parsed;
		},
	});
	return { path: authPath, store };
}

/** Remove stored OAuth tokens and client registrations for a deleted MCP server from `<agentDir>/mcp-auth.json`. */
export async function clearMcpOAuthCredentials(
	agentDir: string,
	serverName: string,
	serverUrl?: string,
): Promise<boolean> {
	const { path: authPath, store } = createOAuthStore(agentDir);
	if (!existsSync(authPath)) return false;
	assertGlobalMcpWrite(authPath, { agentDir, cwd: agentDir });
	let removed = false;
	await store.updateChecked(
		(draft) => {
			const { changed, next } = pruneOAuthStates(draft, serverName, serverUrl);
			removed = changed;
			return changed ? next : draft;
		},
		{
			check: async () => {
				assertGlobalMcpWrite(authPath, { agentDir, cwd: agentDir });
			},
			readBack: async () => undefined,
		},
	);
	return removed;
}

/** Synchronous OAuth credential cleanup matching `removeMcpServerInJsonSync`. */
export function clearMcpOAuthCredentialsSync(
	agentDir: string,
	serverName: string,
	serverUrl?: string,
): boolean {
	const { path: authPath, store } = createOAuthStore(agentDir);
	if (!existsSync(authPath)) return false;
	assertGlobalMcpWrite(authPath, { agentDir, cwd: agentDir });
	let removed = false;
	store.updateSync((draft) => {
		assertGlobalMcpWrite(authPath, { agentDir, cwd: agentDir });
		const { changed, next } = pruneOAuthStates(draft, serverName, serverUrl);
		removed = changed;
		return changed ? next : draft;
	});
	return removed;
}
