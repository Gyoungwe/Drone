import { ensureBuiltinMcpEnabled } from "../../session-engine/mcp-config";
import { type McpJsonTarget, updateMcpJson } from "../../session-engine/mcp-json-store";
import { type McpSettingsScope, mcpSettings } from "../../session-engine/mcp-settings";
import {
	type ConnectorCatalogBrowseParams,
	type ConnectorCatalogBrowseResult,
	type ConnectorCatalogExposure,
	type ConnectorCatalogItem,
	type ConnectorCatalogSourceId,
	type InstallCatalogConnectorInput,
	type InstallCatalogConnectorResult,
	type IntegrationToggleEntry,
	type McpReloadReceipt,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
} from "../types";
import {
	BIOCONTEXT_OFFLINE_FALLBACK,
	CONNECTOR_CATALOG_SOURCES,
	CURATED_RESEARCH_CONNECTORS,
	type RawConnectorCatalogItem,
} from "./connectors-catalog-data";
import {
	asRecord,
	isBlockedConnectorVendor,
	parseBioContextRegistryPayload,
	parseGithubMcpRegistryPayload,
	parseOfficialRegistryPayload,
	trimmedString,
} from "./connectors-registry-parsers";
import {
	formatMcpEntry,
	validateHttpsUrl,
	validateStdioArgs,
	validateStdioCommand,
	validateStdioEnvPatch,
} from "./mcp-validation";
import { resolveProjectScope } from "./project-scope";
import { isPrototypeKey } from "./settings-guards";
import { fetchSafeHttpsBuffer, MAX_REMOTE_API_BYTES, type SafeFetchOptions } from "./skills-fetch";

export {
	parseBioContextRegistryPayload,
	parseGithubMcpRegistryPayload,
	parseOfficialRegistryPayload,
} from "./connectors-registry-parsers";

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 64;
const UNRESOLVED_URL_TEMPLATE_RE = /\{[^}]+\}|<[^>]+>|%7b[^%]+%7d|%3c[^%]+%3e|YOUR_/i;
const SAFE_MCP_SERVER_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_MCP_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const VALID_SOURCES = new Set<ConnectorCatalogSourceId>([
	"curated-research",
	"biocontext-registry",
	"github-mcp-registry",
	"official-mcp-registry",
]);
type RemoteRegistrySource = "biocontext-registry" | "github-mcp-registry" | "official-mcp-registry";
const REMOTE_META: Record<
	RemoteRegistrySource,
	{ host: string; url: (q: string) => string; parse: (t: string) => RawConnectorCatalogItem[]; warn: string }
> = {
	"biocontext-registry": {
		host: "biocontext.ai",
		url: () => "https://biocontext.ai/registry.json",
		parse: parseBioContextRegistryPayload,
		warn: "BioContextAI 注册表暂不可用或触发限流，已展示离线生信代表项",
	},
	"github-mcp-registry": {
		host: "api.mcp.github.com",
		url: (q) =>
			`https://api.mcp.github.com/v0.1/servers?${q ? `search=${encodeURIComponent(q)}&` : ""}limit=50`,
		parse: parseGithubMcpRegistryPayload,
		warn: "GitHub MCP Registry 暂不可用或请求超时，请稍后重试或切换科研精选目录",
	},
	"official-mcp-registry": {
		host: "registry.modelcontextprotocol.io",
		url: (q) =>
			`https://registry.modelcontextprotocol.io/v0.1/servers?version=latest${q ? `&search=${encodeURIComponent(q)}` : ""}&limit=50`,
		parse: parseOfficialRegistryPayload,
		warn: "Official MCP Registry 暂不可用或请求超时，请稍后重试或切换科研精选目录",
	},
};

interface CacheEntry {
	readonly items: readonly RawConnectorCatalogItem[];
	readonly warning: string | null;
	readonly expiresAt: number;
}
const catalogCache = new Map<string, CacheEntry>();
function badArgs(msg: string): never {
	throw new NshHostError("INVALID_ARGS", msg);
}
export const clearConnectorCatalogCache = (): void => catalogCache.clear();

function normUrl(raw?: string | null): string | null {
	if (!raw) return null;
	try {
		const u = new URL(raw);
		return `${u.origin}${u.pathname.replace(/\/+$/, "")}`.toLowerCase();
	} catch {
		return null;
	}
}

function hydrateInstalled(
	ctx: NshHostContext,
	items: readonly RawConnectorCatalogItem[],
	rawCwd?: unknown,
): ConnectorCatalogItem[] {
	const scope =
		rawCwd !== undefined && rawCwd !== null && rawCwd !== ""
			? resolveProjectScope(ctx, rawCwd, ctx.agentDir)
			: undefined;
	const installed = mcpSettings(ctx.agentDir, scope).list();
	return items.map((item) => {
		const itemUrl = normUrl(item.url);
		const match = installed.find((e) => {
			if (e.name.toLowerCase() === item.id.toLowerCase()) return true;
			const cfg = e.config as { url?: string; command?: string; args?: string[] };
			if (item.transport === "streamable-http" && itemUrl && cfg.url) return normUrl(cfg.url) === itemUrl;
			if (item.transport === "stdio" && item.command && cfg.command === item.command) {
				const [a, b] = [item.args ?? [], cfg.args ?? []];
				return a.length === b.length && a.every((v, i) => v === b[i]);
			}
			return false;
		});
		return {
			...item,
			serverName: match?.name ?? item.id,
			readOnly: item.accessMode === "read-only",
			installed: Boolean(match),
			installedServerName: match?.name ?? null,
		};
	});
}

async function fetchRemoteRegistry(
	source: RemoteRegistrySource,
	query: string,
	refresh: boolean,
	fetchOpts: SafeFetchOptions,
): Promise<{ items: readonly RawConnectorCatalogItem[]; cached: boolean; warning: string | null }> {
	const q = query.trim();
	const key = source === "biocontext-registry" ? source : `${source}:${q.toLowerCase()}`;
	const now = Date.now();
	const hit = !refresh ? catalogCache.get(key) : undefined;
	if (hit && hit.expiresAt > now) return { items: hit.items, cached: true, warning: hit.warning };
	const meta = REMOTE_META[source];
	try {
		const { buffer } = await fetchSafeHttpsBuffer(meta.url(q), {
			maxBytes: MAX_REMOTE_API_BYTES,
			accept: "application/json",
			allowedHosts: [meta.host],
			...fetchOpts,
		});
		const parsed = meta.parse(buffer.toString("utf8"));
		const fallback = source === "biocontext-registry" && parsed.length === 0;
		const items = fallback ? BIOCONTEXT_OFFLINE_FALLBACK : parsed;
		const warning = fallback ? meta.warn : null;
		if (catalogCache.size >= MAX_CACHE_ENTRIES) {
			const oldest = catalogCache.keys().next().value;
			if (oldest !== undefined) catalogCache.delete(oldest);
		}
		catalogCache.set(key, { items, warning, expiresAt: now + CACHE_TTL_MS });
		return { items, cached: false, warning };
	} catch {
		return {
			items: source === "biocontext-registry" ? BIOCONTEXT_OFFLINE_FALLBACK : [],
			cached: false,
			warning: meta.warn,
		};
	}
}

export async function browseConnectorCatalog(
	ctx: NshHostContext,
	rawParams?: ConnectorCatalogBrowseParams & { cwd?: string; projectCwd?: string },
	fetchOpts: SafeFetchOptions = {},
): Promise<ConnectorCatalogBrowseResult> {
	const rawSource = trimmedString(rawParams?.source) || "curated-research";
	const activeSource = rawSource as ConnectorCatalogSourceId;
	if (!VALID_SOURCES.has(activeSource)) badArgs(`Unknown connector catalog source: ${rawSource}`);
	const query = typeof rawParams?.query === "string" ? rawParams.query.slice(0, 120) : "";
	const fetched =
		activeSource === "curated-research"
			? { items: CURATED_RESEARCH_CONNECTORS, cached: false, warning: null }
			: await fetchRemoteRegistry(activeSource, query, rawParams?.refresh === true, fetchOpts);
	const q = query.trim().toLowerCase();
	const filtered =
		activeSource === "official-mcp-registry" || activeSource === "github-mcp-registry" || !q
			? fetched.items
			: fetched.items.filter((i) =>
					[i.id, i.name, i.description, i.category, i.license, i.homepage]
						.join(" ")
						.toLowerCase()
						.includes(q),
				);
	const items = hydrateInstalled(ctx, filtered, rawParams?.cwd ?? rawParams?.projectCwd);
	return {
		sources: CONNECTOR_CATALOG_SOURCES,
		activeSource,
		items,
		totalCount: items.length,
		cached: fetched.cached,
		warning: fetched.warning,
	};
}

const slugifyMcpServerName = (raw: string): string =>
	raw
		.trim()
		.toLowerCase()
		.replaceAll(/[^a-z0-9-]+/g, "-")
		.replaceAll(/^-+|-+$/g, "")
		.slice(0, 64)
		.replaceAll(/-+$/g, "");

export function resolveMcpServerName(rawId?: string, rawName?: string): string {
	const [id, name] = [(rawId ?? "").trim(), (rawName ?? "").trim()];
	if (
		(!id && !name) ||
		id.includes("..") ||
		name.includes("..") ||
		isPrototypeKey(id) ||
		isPrototypeKey(name)
	) {
		throw new NshHostError("INVALID_ARGS", "Invalid MCP server name");
	}
	if (name && SAFE_MCP_SERVER_NAME_RE.test(name)) return name;
	const rawCandidate = id
		? SAFE_MCP_SERVER_NAME_RE.test(id)
			? id
			: SAFE_MCP_ID_RE.test(id)
				? id.toLowerCase().replaceAll(".", "-")
				: slugifyMcpServerName(id)
		: slugifyMcpServerName(name);
	const normalized = rawCandidate
		.replaceAll(/^-+|-+$/g, "")
		.slice(0, 64)
		.replaceAll(/-+$/g, "");
	if (!normalized || !SAFE_MCP_SERVER_NAME_RE.test(normalized) || isPrototypeKey(normalized)) {
		throw new NshHostError("INVALID_ARGS", "Invalid MCP server name");
	}
	return normalized;
}

function resolveSafeExposure(id: string, rawExposure: unknown): ConnectorCatalogExposure {
	if (id.toLowerCase() === "tooluniverse") return "codemode";
	if (rawExposure === undefined)
		return CURATED_RESEARCH_CONNECTORS.find((item) => item.id === id)?.defaultExposure ?? "deferred";
	if (rawExposure !== "deferred" && rawExposure !== "codemode") {
		throw new NshHostError("INVALID_ARGS", "Catalog connectors only allow 'deferred' or 'codemode' exposure");
	}
	return rawExposure;
}

function buildConnectorMcpConfig(
	rec: Record<string, unknown>,
	exposure: ConnectorCatalogExposure,
): Record<string, unknown> {
	if (rec.transport === "streamable-http") {
		const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
		if (!rawUrl || UNRESOLVED_URL_TEMPLATE_RE.test(rawUrl))
			badArgs("Replace placeholder segments in connector URL before installing");
		return { url: validateHttpsUrl(rawUrl, { allowLoopback: false }), exposure };
	}
	const command = validateStdioCommand(rec.command);
	const args = rec.args !== undefined ? validateStdioArgs(rec.args) : undefined;
	const env = rec.env !== undefined ? validateStdioEnvPatch(rec.env) : undefined;
	return {
		command,
		...(args ? { args } : {}),
		...(env ? { env } : {}),
		exposure,
	};
}

async function persistConnectorServer(
	agentDir: string,
	serverName: string,
	entryConfig: Record<string, unknown>,
	target: McpJsonTarget,
	readScope?: McpSettingsScope,
): Promise<IntegrationToggleEntry> {
	await updateMcpJson(target, (servers) => {
		const next: Record<string, unknown> = {
			...(asRecord(servers[serverName]) ?? {}),
			...entryConfig,
			enabled: true,
		};
		if ("url" in entryConfig) {
			delete next.command;
			delete next.args;
			delete next.env;
			delete next.cwd;
		} else {
			delete next.url;
			delete next.headers;
			delete next.oauth;
			delete next.auth;
			if (!("args" in entryConfig)) delete next.args;
			if (!("env" in entryConfig)) delete next.env;
		}
		return { ...servers, [serverName]: next };
	});
	ensureBuiltinMcpEnabled(agentDir, readScope?.projectTrusted ? readScope.cwd : undefined);
	const saved = mcpSettings(agentDir, readScope)
		.list()
		.find((s) => s.name === serverName);
	if (!saved) throw new NshHostError("WRITE_FAILED", "MCP server verification failed");
	return formatMcpEntry(saved);
}

export async function installCatalogConnector(
	ctx: NshHostContext,
	rawInput: unknown,
): Promise<InstallCatalogConnectorResult> {
	const rec = asRecord(rawInput);
	if (!rec) badArgs("Expected connector installation input object");
	const [rawId, rawName] = [trimmedString(rec.id), trimmedString(rec.name)];
	if (!rawId && !rawName) badArgs("Connector id or name is required");
	const argsList = Array.isArray(rec.args) ? rec.args.filter((a): a is string => typeof a === "string") : [];
	if (
		isBlockedConnectorVendor([
			rawId,
			rawName,
			trimmedString(rec.url),
			trimmedString(rec.command),
			...argsList,
		])
	)
		throw new NshHostError("LICENSE_BLOCKED", "Blocked proprietary connector vendor (Augmented-Nature)");
	if (rec.transport !== "streamable-http" && rec.transport !== "stdio")
		badArgs("Unsupported connector transport");

	const requestedScope =
		rec.scope === "project"
			? "project"
			: rec.scope === "global" || rec.scope === undefined
				? "global"
				: badArgs("Invalid MCP scope");
	const rawCwd = rec.cwd ?? rec.projectCwd;
	let target: McpJsonTarget = { scope: "global", agentDir: ctx.agentDir };
	let readScope: McpSettingsScope | undefined;
	if (requestedScope === "project") {
		if (!rawCwd) badArgs("Project cwd is required for project-scoped installation");
		const resolved = resolveProjectScope(ctx, rawCwd, ctx.agentDir);
		if (!resolved.projectTrusted) {
			throw new NshHostError("UNTRUSTED_PROJECT", "Project must be trusted before writing .pi/mcp.json");
		}
		target = { scope: "project", agentDir: ctx.agentDir, cwd: resolved.cwd, projectTrusted: true };
		readScope = resolved;
	}

	const serverName = resolveMcpServerName(rawId, rawName);
	const exposure = resolveSafeExposure(rawId || serverName, rec.exposure);
	const created = await persistConnectorServer(
		ctx.agentDir,
		serverName,
		buildConnectorMcpConfig(rec, exposure),
		target,
		readScope,
	);
	const reload: McpReloadReceipt | undefined = await ctx.backend.sessions?.reloadMcpSessions?.(
		target.scope === "project" ? target.cwd : undefined,
	);
	return { ok: true, serverName: created.id, exposure, entry: created, ...(reload ? { reload } : {}) };
}

export function connectorCatalogHandlers(
	ctx: NshHostContext,
	fetchOpts: SafeFetchOptions = {},
): Record<string, RpcHandler> {
	return {
		"settings.browseConnectorCatalog": (p) =>
			browseConnectorCatalog(
				ctx,
				p as (ConnectorCatalogBrowseParams & { cwd?: string; projectCwd?: string }) | undefined,
				fetchOpts,
			),
		"settings.installCatalogConnector": (i: unknown) =>
			installCatalogConnector(ctx, i as InstallCatalogConnectorInput),
	};
}
