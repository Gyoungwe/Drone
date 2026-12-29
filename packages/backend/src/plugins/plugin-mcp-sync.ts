import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type { PluginScope } from "@gyoungwe/drone-contracts/nsh-protocol";
import { isBlockedMcpHost, isLoopbackHttpUrl, isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";
import { ensureBuiltinMcpEnabled } from "../session-engine/mcp-config";
import { type McpJsonTarget, updateMcpJson } from "../session-engine/mcp-json-store";
import { type ComponentKey, type ComponentOwnersTable, makeComponentKey } from "./component-owners";
import type { DronePluginManifest } from "./manifest";
import { assertSafeTreeRelativePath, computeTreeDigest, type SafeSourceFile } from "./source-tree";

type PluginMcpServerDecl = DronePluginManifest["mcpServers"][number];

export interface SyncPluginMcpOptions {
	readonly revisionDir?: string;
	readonly pluginDataDir?: string;
}

export function computePreviewDigest(input: {
	readonly manifest: DronePluginManifest;
	readonly files: readonly SafeSourceFile[];
	readonly scope: PluginScope;
	readonly projectCwd?: string;
}): string {
	const { manifest, files, scope, projectCwd } = input;
	const payload = {
		sourceKey: manifest.sourceKey,
		pluginKey: manifest.pluginKey,
		version: manifest.version,
		scope,
		projectCwd: projectCwd ?? null,
		domains: manifest.domains,
		skills: manifest.skills.map((s) => s.id),
		mcpServers: manifest.mcpServers.map((m) => m.id),
		sidecars: manifest.sidecars.map((v) => v.id),
		treeDigest: computeTreeDigest(files),
	};
	return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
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

export const VIRTUAL_VIEWER_MCP_IDS: ReadonlySet<string> = new Set([
	"citations_viewer",
	"citations_viewer_mcp",
	"curated_dataset_viewer",
	"dataset_viewer",
]);
const SAFE_MCP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const FLAG_ASSIGN_RE = /^(--?[A-Za-z0-9_.-]+=)(.+)$/u;
const SAFE_FLAG_RE = /^(?:-[A-Za-z0-9]+|--[A-Za-z0-9][A-Za-z0-9_.-]*)$/u;
const SAFE_SCOPED_PKG_RE = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?:@[A-Za-z0-9._^~+-]+)?$/u;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/u;
const PLUGIN_ROOT_TOKEN = ["$", "{PLUGIN_ROOT}"].join("");
const PLUGIN_DATA_TOKEN = ["$", "{PLUGIN_DATA}"].join("");

const resolveMcpJsonFilePath = (agentDir: string, scope: "global" | "project", projectCwd?: string) =>
	scope === "project" && projectCwd ? join(projectCwd, ".pi", "mcp.json") : join(agentDir, "mcp.json");

const resolveTarget = (agentDir: string, scope: "global" | "project", projectCwd?: string): McpJsonTarget =>
	scope === "project" && projectCwd
		? { scope: "project", agentDir, cwd: projectCwd, projectTrusted: true }
		: { scope: "global", agentDir };

const asRecord = (raw: unknown): Record<string, unknown> | null =>
	raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;

const isWithinOrEqual = (candidate: string, root: string): boolean => {
	const rel = relative(root, candidate);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** Detects MCP server IDs that already exist in `mcp.json` outside Drone plugin ownership. */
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
		servers = asRecord(asRecord(safeJsonParse(readFileSync(mcpPath, "utf8")))?.mcpServers);
	} catch {
		return userKeys;
	}
	if (!servers) return userKeys;
	for (const id of mcpIds) {
		if (VIRTUAL_VIEWER_MCP_IDS.has(id) || !SAFE_MCP_ID_RE.test(id) || isPrototypeKey(id)) continue;
		const key = makeComponentKey("mcp", id);
		if (!existingOwners[key]?.managedByDrone && Object.hasOwn(servers, id)) userKeys.add(key);
	}
	return userKeys;
}

function isSafeControlledMcpUrl(rawUrl: string): boolean {
	const trimmed = rawUrl.trim();
	if (!trimmed || hasControlChar(trimmed, { includeLineSeparators: true }) || !URL.canParse(trimmed)) {
		return false;
	}
	const parsed = new URL(trimmed);
	if (parsed.username || parsed.password) return false;
	return parsed.protocol === "https:"
		? !isBlockedMcpHost(parsed.hostname)
		: parsed.protocol === "http:" && isLoopbackHttpUrl(trimmed, parsed);
}

function safeRealpath(p: string): string | null {
	try {
		return realpathSync(p);
	} catch {
		return null;
	}
}

const DARWIN_OS_ROOT_SYMLINKS = new Set(["/var", "/tmp", "/etc"]);

function hasSymlinkAncestorSync(targetPath: string): boolean {
	let cur = resolve(targetPath);
	for (;;) {
		const parent = dirname(cur);
		if (parent === cur) return false;
		cur = parent;
		if (process.platform === "darwin" && DARWIN_OS_ROOT_SYMLINKS.has(cur)) continue;
		const st = lstatSync(cur, { throwIfNoEntry: false });
		if (st?.isSymbolicLink()) return true;
	}
}

function resolveRegularDirRoot(dirPath: string | undefined, requireExists: boolean): string | null {
	if (!dirPath || hasControlChar(dirPath, { includeLineSeparators: true }) || !isAbsolute(dirPath))
		return null;
	const resolved = resolve(dirPath);
	if (hasSymlinkAncestorSync(resolved)) return null;
	const st = lstatSync(resolved, { throwIfNoEntry: false });
	if (!st) return requireExists ? null : resolved;
	return st.isSymbolicLink() || !st.isDirectory() ? null : safeRealpath(resolved);
}

function confineRelativeUnderRoot(rootDir: string, rawRel: string): string | null {
	let safeRel: string;
	try {
		safeRel = assertSafeTreeRelativePath(rawRel);
	} catch {
		return null;
	}
	let cursor = rootDir;
	for (const seg of safeRel.split("/")) {
		cursor = resolve(cursor, seg);
		if (!isWithinOrEqual(cursor, rootDir) || lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) {
			return null;
		}
	}
	if (existsSync(cursor)) {
		const realTarget = safeRealpath(cursor);
		const realRoot = safeRealpath(rootDir);
		if (!realTarget || !realRoot || !isWithinOrEqual(realTarget, realRoot)) return null;
	}
	return cursor;
}

function expandPlaceholder(value: string, token: string, baseDir: string | null): string | null {
	if (!baseDir) return null;
	if (value === token) return baseDir;
	if (!value.startsWith(`${token}/`)) return null;
	const rest = value.slice(token.length + 1);
	if (rest.includes("${")) return null;
	return confineRelativeUnderRoot(baseDir, rest);
}

const hasUnsafePathSyntax = (value: string): boolean =>
	value === ".." ||
	value.startsWith("../") ||
	value.includes("/../") ||
	value.endsWith("/..") ||
	value.includes("\\") ||
	DRIVE_PREFIX_RE.test(value) ||
	isAbsolute(value);

function resolveSingleMcpArg(
	arg: string,
	realRevisionDir: string | null,
	resolvedDataDir: string | null,
): string | null {
	if (hasControlChar(arg, { includeLineSeparators: true }) || arg.includes("\0")) return null;
	const flagMatch = FLAG_ASSIGN_RE.exec(arg);
	const prefix = flagMatch?.[1] ?? "";
	const body = flagMatch?.[2] ?? arg;
	if (body.includes("${")) {
		const hasRoot = body.startsWith(PLUGIN_ROOT_TOKEN);
		const hasData = body.startsWith(PLUGIN_DATA_TOKEN);
		if (!hasRoot && !hasData) return null;
		const expanded = hasRoot
			? expandPlaceholder(body, PLUGIN_ROOT_TOKEN, realRevisionDir)
			: expandPlaceholder(body, PLUGIN_DATA_TOKEN, resolvedDataDir);
		return expanded ? `${prefix}${expanded}` : null;
	}
	if (hasUnsafePathSyntax(body)) return null;
	if (!prefix && body.startsWith("-")) return !body.includes("..") && SAFE_FLAG_RE.test(body) ? arg : null;
	if (body.startsWith("@")) return !body.includes("..") && SAFE_SCOPED_PKG_RE.test(body) ? arg : null;
	if (/^https?:\/\//iu.test(body)) return arg;
	if (body.startsWith("./") || body.includes("/")) {
		if (!realRevisionDir) return null;
		const confined = confineRelativeUnderRoot(realRevisionDir, body.startsWith("./") ? body.slice(2) : body);
		return confined ? `${prefix}${confined}` : null;
	}
	if (!realRevisionDir) return arg;
	const st = lstatSync(resolve(realRevisionDir, body), { throwIfNoEntry: false });
	if (st?.isSymbolicLink()) return null;
	if (prefix) return arg;
	return st?.isFile() ? confineRelativeUnderRoot(realRevisionDir, body) : arg;
}

export function resolveControlledMcpArgs(
	args: readonly string[],
	options?: SyncPluginMcpOptions,
): readonly string[] | null {
	const rev = options?.revisionDir ? resolveRegularDirRoot(options.revisionDir, true) : null;
	const data = options?.pluginDataDir ? resolveRegularDirRoot(options.pluginDataDir, false) : null;
	if ((options?.revisionDir && !rev) || (options?.pluginDataDir && !data)) return null;
	const resolved: string[] = [];
	for (const raw of args) {
		const next = resolveSingleMcpArg(String(raw), rev, data);
		if (next === null) return null;
		resolved.push(next);
	}
	return resolved;
}

function buildControlledMcpEntry(
	server: PluginMcpServerDecl,
	options?: SyncPluginMcpOptions,
): Record<string, unknown> | null {
	if (VIRTUAL_VIEWER_MCP_IDS.has(server.id) || !SAFE_MCP_ID_RE.test(server.id) || isPrototypeKey(server.id)) {
		return null;
	}
	if (server.url) {
		return isSafeControlledMcpUrl(server.url)
			? { url: server.url.trim(), exposure: server.exposure, enabled: true }
			: null;
	}
	if (!server.command) return null;
	const rawCmd = server.command.trim();
	if (!rawCmd || rawCmd.startsWith("-") || hasControlChar(rawCmd, { includeLineSeparators: true }))
		return null;
	const resolvedCmd = resolveControlledMcpArgs([rawCmd], options)?.[0];
	const args = resolveControlledMcpArgs(server.args?.map(String) ?? [], options);
	if (!resolvedCmd || !args) return null;
	return { command: resolvedCmd, ...(args.length ? { args } : {}), exposure: server.exposure, enabled: true };
}

/** Syncs secret-free controlled MCP server entries from a plugin manifest into `mcp.json`. */
export async function syncPluginMcpServersOnInstall(
	agentDir: string,
	manifest: DronePluginManifest,
	scope: "global" | "project",
	projectCwd?: string,
	componentOwners?: ComponentOwnersTable,
	options?: SyncPluginMcpOptions,
): Promise<readonly string[]> {
	const entries = manifest.mcpServers
		.map((s) => ({ id: s.id, config: buildControlledMcpEntry(s, options) }))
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
	if (written.length > 0) ensureBuiltinMcpEnabled(agentDir, scope === "project" ? projectCwd : undefined);
	return written;
}

/** Removes Drone-managed MCP entries from `mcp.json` on plugin removal/update drop. */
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
	const removed: string[] = [];
	await updateMcpJson(resolveTarget(agentDir, scope, projectCwd), (servers) => {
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
