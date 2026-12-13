import { mcpSettings } from "../../session-engine/mcp-settings";
import {
	type ConnectorCatalogBrowseParams,
	type ConnectorCatalogBrowseResult,
	type ConnectorCatalogExposure,
	type ConnectorCatalogItem,
	type ConnectorCatalogSourceId,
	type InstallCatalogConnectorInput,
	type InstallCatalogConnectorResult,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
} from "../types";
import { addMcpServerStructured, updateMcpServerStructured } from "./acp-detect";
import {
	BIOCONTEXT_OFFLINE_FALLBACK,
	CONNECTOR_CATALOG_SOURCES,
	CURATED_RESEARCH_CONNECTORS,
	type RawConnectorCatalogItem,
} from "./connectors-catalog-data";
import {
	asRecord,
	parseBioContextRegistryPayload,
	parseOfficialRegistryPayload,
	trimmedString,
} from "./connectors-registry-parsers";
import { fetchSafeHttpsBuffer, MAX_REMOTE_API_BYTES, type SafeFetchOptions } from "./skills-fetch";

export { parseBioContextRegistryPayload, parseOfficialRegistryPayload } from "./connectors-registry-parsers";

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 64;
const UNRESOLVED_URL_TEMPLATE_RE = /\{[^}]+\}|<[^>]+>|%7b[^%]+%7d|%3c[^%]+%3e|YOUR_/i;
const BIOCONTEXT_HOST = "raw.githubusercontent.com";
const OFFICIAL_HOST = "registry.modelcontextprotocol.io";
const BIOCONTEXT_URL = "https://raw.githubusercontent.com/biocontext-ai/registry/main/registry.json";
const OFFICIAL_URL = "https://registry.modelcontextprotocol.io/v0.1/servers";
const WARN_BIOCONTEXT = "BioContextAI 注册表暂不可用或触发限流，已展示离线生信代表项";
const WARN_OFFICIAL = "Official MCP Registry 暂不可用或请求超时，请稍后重试或切换科研精选目录";
const VALID_SOURCES = new Set<ConnectorCatalogSourceId>([
	"curated-research",
	"biocontext-registry",
	"official-mcp-registry",
]);

interface CacheEntry {
	readonly items: readonly RawConnectorCatalogItem[];
	readonly warning: string | null;
	readonly expiresAt: number;
}

const catalogCache = new Map<string, CacheEntry>();

export function clearConnectorCatalogCache(): void {
	catalogCache.clear();
}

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
	agentDir: string,
	items: readonly RawConnectorCatalogItem[],
): ConnectorCatalogItem[] {
	const installed = mcpSettings(agentDir).list();
	return items.map((item) => {
		const itemUrl = normUrl(item.url);
		const match = installed.find((entry) => {
			if (entry.name.toLowerCase() === item.id.toLowerCase()) return true;
			const cfg = entry.config as { url?: string; command?: string; args?: string[] };
			if (item.transport === "streamable-http" && itemUrl && cfg.url) return normUrl(cfg.url) === itemUrl;
			if (item.transport === "stdio" && item.command && cfg.command === item.command) {
				const a = item.args ?? [];
				const b = cfg.args ?? [];
				return a.length === b.length && a.every((v, idx) => v === b[idx]);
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
	source: "biocontext-registry" | "official-mcp-registry",
	query: string,
	refresh: boolean,
	fetchOpts: SafeFetchOptions,
): Promise<{ items: readonly RawConnectorCatalogItem[]; cached: boolean; warning: string | null }> {
	const q = query.trim();
	const key = source === "official-mcp-registry" ? `${source}:${q.toLowerCase()}` : source;
	const now = Date.now();
	const hit = !refresh ? catalogCache.get(key) : undefined;
	if (hit && hit.expiresAt > now) return { items: hit.items, cached: true, warning: hit.warning };
	const url =
		source === "biocontext-registry"
			? BIOCONTEXT_URL
			: `${OFFICIAL_URL}?${q ? `search=${encodeURIComponent(q)}&` : ""}limit=50`;
	try {
		const { buffer } = await fetchSafeHttpsBuffer(url, {
			maxBytes: MAX_REMOTE_API_BYTES,
			accept: "application/json",
			allowedHosts: [source === "biocontext-registry" ? BIOCONTEXT_HOST : OFFICIAL_HOST],
			...fetchOpts,
		});
		const text = buffer.toString("utf8");
		const parsed =
			source === "biocontext-registry"
				? parseBioContextRegistryPayload(text)
				: parseOfficialRegistryPayload(text);
		const fallback = source === "biocontext-registry" && parsed.length === 0;
		const items = fallback ? BIOCONTEXT_OFFLINE_FALLBACK : parsed;
		const warning = fallback ? WARN_BIOCONTEXT : null;
		if (catalogCache.size >= MAX_CACHE_ENTRIES) {
			const oldest = catalogCache.keys().next().value;
			if (oldest !== undefined) catalogCache.delete(oldest);
		}
		catalogCache.set(key, { items, warning, expiresAt: now + CACHE_TTL_MS });
		return { items, cached: false, warning };
	} catch {
		return source === "biocontext-registry"
			? { items: BIOCONTEXT_OFFLINE_FALLBACK, cached: false, warning: WARN_BIOCONTEXT }
			: { items: [], cached: false, warning: WARN_OFFICIAL };
	}
}

export async function browseConnectorCatalog(
	ctx: NshHostContext,
	rawParams?: ConnectorCatalogBrowseParams,
	fetchOpts: SafeFetchOptions = {},
): Promise<ConnectorCatalogBrowseResult> {
	const rawSource = trimmedString(rawParams?.source) || "curated-research";
	const activeSource = rawSource as ConnectorCatalogSourceId;
	if (!VALID_SOURCES.has(activeSource)) {
		throw new NshHostError("INVALID_ARGS", `Unknown connector catalog source: ${rawSource}`);
	}
	const query = typeof rawParams?.query === "string" ? rawParams.query.slice(0, 120) : "";
	const fetched =
		activeSource === "curated-research"
			? { items: CURATED_RESEARCH_CONNECTORS, cached: false, warning: null }
			: await fetchRemoteRegistry(activeSource, query, rawParams?.refresh === true, fetchOpts);
	const q = query.trim().toLowerCase();
	const filtered =
		activeSource === "official-mcp-registry" || !q
			? fetched.items
			: fetched.items.filter((i) =>
					[i.id, i.name, i.description, i.category, i.license, i.homepage]
						.join(" ")
						.toLowerCase()
						.includes(q),
				);
	const hydrated = hydrateInstalled(ctx.agentDir, filtered);
	return {
		sources: CONNECTOR_CATALOG_SOURCES,
		activeSource,
		items: hydrated,
		totalCount: hydrated.length,
		cached: fetched.cached,
		warning: fetched.warning,
	};
}

function resolveSafeExposure(id: string, rawExposure: unknown): ConnectorCatalogExposure {
	if (rawExposure === undefined) {
		return CURATED_RESEARCH_CONNECTORS.find((item) => item.id === id)?.defaultExposure ?? "deferred";
	}
	if (rawExposure !== "deferred" && rawExposure !== "codemode") {
		throw new NshHostError("INVALID_ARGS", "Catalog connectors only allow 'deferred' or 'codemode' exposure");
	}
	return rawExposure;
}

export async function installCatalogConnector(
	ctx: NshHostContext,
	rawInput: unknown,
): Promise<InstallCatalogConnectorResult> {
	const rec = asRecord(rawInput);
	if (!rec) throw new NshHostError("INVALID_ARGS", "Expected connector installation input object");
	const id = trimmedString(rec.id);
	if (!id) throw new NshHostError("INVALID_ARGS", "Connector id is required");
	if (rec.transport !== "streamable-http" && rec.transport !== "stdio") {
		throw new NshHostError("INVALID_ARGS", "Unsupported connector transport");
	}
	if (
		rec.transport === "streamable-http" &&
		typeof rec.url === "string" &&
		UNRESOLVED_URL_TEMPLATE_RE.test(rec.url)
	) {
		throw new NshHostError("INVALID_ARGS", "Replace placeholder segments in connector URL before installing");
	}
	const exposure = resolveSafeExposure(id, rec.exposure);
	const targetName = trimmedString(rec.name);
	const payload = {
		transport: rec.transport === "streamable-http" ? ("https" as const) : ("stdio" as const),
		...(rec.url !== undefined ? { url: rec.url } : {}),
		...(rec.command !== undefined ? { command: rec.command } : {}),
		...(rec.args !== undefined ? { args: rec.args } : {}),
		...(rec.env !== undefined ? { env: rec.env } : {}),
		exposure,
	};
	const existing = targetName
		? mcpSettings(ctx.agentDir)
				.list()
				.find((s) => s.name === targetName)
		: undefined;
	const created = existing
		? await updateMcpServerStructured(ctx.agentDir, existing.name, { ...payload, enabled: true })
		: await addMcpServerStructured(ctx.agentDir, { name: rec.name, ...payload });
	await ctx.backend.sessions?.reloadMcpSessions?.();
	return { ok: true, serverName: created.id, exposure, entry: created };
}

export function connectorCatalogHandlers(
	ctx: NshHostContext,
	fetchOpts: SafeFetchOptions = {},
): Record<string, RpcHandler> {
	return {
		"settings.browseConnectorCatalog": (params) =>
			browseConnectorCatalog(ctx, params as ConnectorCatalogBrowseParams | undefined, fetchOpts),
		"settings.installCatalogConnector": (input: unknown) =>
			installCatalogConnector(ctx, input as InstallCatalogConnectorInput),
	};
}
