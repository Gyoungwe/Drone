import { mcpSettings } from "../../session-engine/mcp-settings";
import { BoundedTtlMap } from "../../storage/bounded-ttl-map";
import {
	type BioContextBrowseParams,
	type BioContextServerToolsParams,
	type ConnectorCatalogBrowseParams,
	type ConnectorCatalogBrowseResult,
	type ConnectorCatalogItem,
	type ConnectorCatalogSourceId,
	type InstallCatalogConnectorInput,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
} from "../types";
import { browseBioContextCatalog, getBioContextServerTools } from "./biocontext-registry";
import {
	BIOCONTEXT_OFFLINE_FALLBACK,
	CONNECTOR_CATALOG_SOURCES,
	CURATED_RESEARCH_CONNECTORS,
	type RawConnectorCatalogItem,
} from "./connectors-catalog-data";
import { installCatalogConnector, resolveMcpServerName } from "./connectors-catalog-install";
import {
	parseBioContextRegistryPayload,
	parseGithubMcpRegistryPayload,
	parseOfficialRegistryPayload,
	trimmedString,
} from "./connectors-registry-parsers";
import { resolveProjectScope } from "./project-scope";
import { fetchSafeHttpsBuffer, MAX_REMOTE_API_BYTES, type SafeFetchOptions } from "./skills-fetch";

export {
	parseBioContextRegistryPayload,
	parseGithubMcpRegistryPayload,
	parseOfficialRegistryPayload,
} from "./connectors-registry-parsers";
export { installCatalogConnector, resolveMcpServerName };

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 64;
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
}
const catalogCache = new BoundedTtlMap<string, CacheEntry>({
	maxEntries: MAX_CACHE_ENTRIES,
	ttlMs: CACHE_TTL_MS,
});
function badArgs(msg: string): never {
	throw new NshHostError("INVALID_ARGS", msg);
}
export const clearConnectorCatalogCache = (): void => catalogCache.clear();
export const getConnectorCatalogCacheSize = (): number => catalogCache.size;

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
	const hit = !refresh ? catalogCache.get(key) : undefined;
	if (hit) return { items: hit.items, cached: true, warning: hit.warning };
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
		catalogCache.set(key, { items, warning });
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
		"settings.browseBioContextCatalog": (p: unknown) =>
			browseBioContextCatalog(ctx, p as BioContextBrowseParams | undefined, fetchOpts),
		"settings.getBioContextServerTools": (p: unknown) =>
			getBioContextServerTools(ctx, p as BioContextServerToolsParams | string),
	};
}
