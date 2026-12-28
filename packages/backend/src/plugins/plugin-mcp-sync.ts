import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type { PluginScope } from "@gyoungwe/drone-contracts/nsh-protocol";
import { isBlockedMcpHost, isLoopbackHttpUrl, isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";
import { ensureBuiltinMcpEnabled } from "../session-engine/mcp-config";
import { type McpJsonTarget, updateMcpJson } from "../session-engine/mcp-json-store";
import { type ComponentKey, type ComponentOwnersTable, makeComponentKey } from "./component-owners";
import type { DronePluginManifest } from "./manifest";
import { computeTreeDigest, type SafeSourceFile } from "./source-tree";

type PluginMcpServerDecl = DronePluginManifest["mcpServers"][number];

export function computePreviewDigest(input: {
	readonly manifest: DronePluginManifest;
	readonly files: readonly SafeSourceFile[];
	readonly scope: PluginScope;
	readonly projectCwd?: string;
}): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				sourceKey: input.manifest.sourceKey,
				pluginKey: input.manifest.pluginKey,
				version: input.manifest.version,
				scope: input.scope,
				projectCwd: input.projectCwd ?? null,
				domains: input.manifest.domains,
				skills: input.manifest.skills.map((s) => s.id),
				mcpServers: input.manifest.mcpServers.map((m) => m.id),
				sidecars: input.manifest.sidecars.map((v) => v.id),
				treeDigest: computeTreeDigest(input.files),
			}),
		)
		.digest("hex");
}

export function deriveInstallId(pluginKey: string, scope: PluginScope, projectCwd?: string): string {
	const hash = createHash("sha256")
		.update(`${pluginKey}|${scope}|${projectCwd ?? ""}`)
		.digest("hex")
		.slice(0, 12);
	const safeSlug = pluginKey
		.replaceAll(/[^A-Za-z0-9_-]+/gu, "-")
		.replaceAll(/^-+|-+$/gu, "")
		.slice(0, 32);
	return `${safeSlug || "plugin"}-${hash}`;
}

const VIRTUAL_VIEWER_MCP_IDS = new Set(["citations_viewer", "curated_dataset_viewer"]);
const SAFE_MCP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;

function resolveMcpJsonFilePath(agentDir: string, scope: "global" | "project", projectCwd?: string): string {
	return scope === "project" && projectCwd ? join(projectCwd, ".pi", "mcp.json") : join(agentDir, "mcp.json");
}

/**
 * Detects MCP server IDs that already exist in `mcp.json` outside Drone plugin ownership
 * so plugin install never overwrites user-authored entries and uninstall never deletes them.
 */
export function detectPreExistingUserMcpServers(
	agentDir: string,
	mcpIds: readonly string[],
	existingOwners: ComponentOwnersTable,
	scope: "global" | "project",
	projectCwd?: string,
): Set<ComponentKey> {
	const userKeys = new Set<ComponentKey>();
	const mcpPath = resolveMcpJsonFilePath(agentDir, scope, projectCwd);
	if (!existsSync(mcpPath)) return userKeys;
	let servers: Record<string, unknown> | null = null;
	try {
		const parsed = asRecord(safeJsonParse(readFileSync(mcpPath, "utf8")));
		servers = parsed ? asRecord(parsed.mcpServers) : null;
	} catch {
		return userKeys;
	}
	if (!servers) return userKeys;
	for (const id of mcpIds) {
		if (VIRTUAL_VIEWER_MCP_IDS.has(id) || !SAFE_MCP_ID_RE.test(id) || isPrototypeKey(id)) continue;
		const key = makeComponentKey("mcp", id);
		const ownerRec = Object.hasOwn(existingOwners, key) ? existingOwners[key] : undefined;
		if (ownerRec?.managedByDrone) continue;
		if (Object.hasOwn(servers, id)) userKeys.add(key);
	}
	return userKeys;
}

function isSafeControlledMcpUrl(rawUrl: string): boolean {
	const trimmed = rawUrl.trim();
	if (!trimmed || hasControlChar(trimmed, { includeLineSeparators: true })) return false;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return false;
	}
	if (parsed.username || parsed.password) return false;
	if (parsed.protocol === "https:") return !isBlockedMcpHost(parsed.hostname);
	return parsed.protocol === "http:" && isLoopbackHttpUrl(trimmed, parsed);
}

function resolveTarget(agentDir: string, scope: "global" | "project", projectCwd?: string): McpJsonTarget {
	return scope === "project" && projectCwd
		? { scope: "project", agentDir, cwd: projectCwd, projectTrusted: true }
		: { scope: "global", agentDir };
}

function asRecord(raw: unknown): Record<string, unknown> | null {
	return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function buildControlledMcpEntry(server: PluginMcpServerDecl): Record<string, unknown> | null {
	if (VIRTUAL_VIEWER_MCP_IDS.has(server.id)) return null;
	if (!SAFE_MCP_ID_RE.test(server.id) || isPrototypeKey(server.id)) return null;
	if (server.url) {
		if (!isSafeControlledMcpUrl(server.url)) return null;
		return {
			url: server.url.trim(),
			exposure: server.exposure,
			enabled: true,
		};
	}
	if (server.command) {
		const cmd = server.command.trim();
		if (!cmd || hasControlChar(cmd, { includeLineSeparators: true })) return null;
		const args = server.args?.map((a) => String(a)) ?? [];
		if (args.some((a) => hasControlChar(a, { includeLineSeparators: true }))) return null;
		return {
			command: cmd,
			...(args.length ? { args } : {}),
			exposure: server.exposure,
			enabled: true,
		};
	}
	return null;
}

/**
 * Syncs secret-free controlled MCP server entries from a plugin manifest into `mcp.json`
 * using pure Pi `mcp.json` schema (ownership lives in `plugins/registry.json` `componentOwners`).
 * Never writes plaintext secrets and never overwrites user-configured entries.
 */
export async function syncPluginMcpServersOnInstall(
	agentDir: string,
	manifest: DronePluginManifest,
	scope: "global" | "project",
	projectCwd?: string,
	componentOwners?: ComponentOwnersTable,
): Promise<readonly string[]> {
	const entries = manifest.mcpServers
		.map((s) => ({ id: s.id, config: buildControlledMcpEntry(s) }))
		.filter((item): item is { id: string; config: Record<string, unknown> } => item.config !== null);
	if (entries.length === 0) return [];

	const target = resolveTarget(agentDir, scope, projectCwd);
	const written: string[] = [];
	await updateMcpJson(target, (servers) => {
		const next: Record<string, unknown> = { ...servers };
		for (const { id, config } of entries) {
			const key = makeComponentKey("mcp", id);
			const isManaged = componentOwners
				? componentOwners[key]?.managedByDrone === true
				: !Object.hasOwn(servers, id);
			if (!isManaged) continue;
			next[id] = config;
			written.push(id);
		}
		return next;
	});
	if (written.length > 0) {
		ensureBuiltinMcpEnabled(agentDir, scope === "project" ? projectCwd : undefined);
	}
	return written;
}

/**
 * Removes Drone-managed MCP entries from `mcp.json` on plugin removal/update drop.
 * Only removes keys verified as Drone-managed last-owner removals by `planComponentRemoval`.
 */
export async function removePluginMcpServersOnRemove(
	agentDir: string,
	removableKeys: readonly ComponentKey[],
	scope: "global" | "project",
	projectCwd?: string,
): Promise<readonly string[]> {
	const ids = removableKeys
		.filter((k) => k.startsWith("mcp:"))
		.map((k) => k.slice("mcp:".length))
		.filter((id) => Boolean(id) && !VIRTUAL_VIEWER_MCP_IDS.has(id));
	if (ids.length === 0) return [];

	const target = resolveTarget(agentDir, scope, projectCwd);
	const removed: string[] = [];
	await updateMcpJson(target, (servers) => {
		const next: Record<string, unknown> = { ...servers };
		for (const id of ids) {
			if (!Object.hasOwn(servers, id)) continue;
			delete next[id];
			removed.push(id);
		}
		return next;
	});
	return removed;
}
