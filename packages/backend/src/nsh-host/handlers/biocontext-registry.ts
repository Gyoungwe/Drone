import { lookup as dnsLookup } from "node:dns/promises";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { followRedirects, type HttpsDownloadFetcher, readBoundedBytes } from "../../https-download";
import { JsonStore } from "../../json-store";
import { mcpSettings } from "../../session-engine/mcp-settings";
import { droneDir } from "../../storage/drone-dir";
import {
	type BioContextBrowseParams,
	type BioContextBrowseResult,
	type BioContextRuntimeAvailability,
	type BioContextServerToolsParams,
	type BioContextServerToolsResult,
	type NshHostContext,
	NshHostError,
} from "../types";
import {
	BIOCONTEXT_OFFLINE_TOP_12,
	type CachedBioContextItem,
	filterBioContextCatalog,
	probeLocalRuntimes,
} from "./biocontext-classifier";
import {
	type BioContextToolsSummaryEntry,
	compressBioContextToolsPayload,
	joinBioContextRegistryAndMcp,
} from "./biocontext-parser";
import { asRecord, trimmedString } from "./connectors-registry-parsers";
import { resolveProjectScope } from "./project-scope";
import {
	assertNoSymlinkAncestors,
	isBlockedMcpHost,
	isIpLiteralHost,
	isProxyFakeIpAddress,
} from "./settings-guards";
import { assertSafeHttpsUrl, MAX_REMOTE_API_BYTES, type SafeFetchOptions } from "./skills-fetch";

export { probeLocalRuntimes, resetBioContextRuntimeProbeCache } from "./biocontext-classifier";
export { compressBioContextToolsPayload, joinBioContextRegistryAndMcp } from "./biocontext-parser";

const [REGISTRY_URL, MCP_URL, TOOLS_URL] = [
	"https://biocontext.ai/registry.json",
	"https://biocontext.ai/mcp.json",
	"https://biocontext.ai/mcp_tools.json",
];
const [MAX_TOOLS_BYTES, CACHE_TTL_MS] = [16 * 1024 * 1024, 24 * 60 * 60 * 1000];
const OFFLINE_WARN = "BioContextAI 注册表暂不可用，已展示离线 Top 12 生物医学精选服务";

interface CatalogDiskCache {
	readonly version: 1;
	readonly registryEtag?: string;
	readonly mcpEtag?: string;
	readonly toolsEtag?: string;
	readonly fetchedAt: string;
	readonly expiresAt: number;
	readonly items: readonly CachedBioContextItem[];
}
interface ToolsDiskIndex {
	readonly version: 1;
	readonly toolsEtag?: string;
	readonly updatedAt: string;
	readonly servers: Readonly<Record<string, BioContextToolsSummaryEntry>>;
}
export interface BioContextRegistryOptions extends SafeFetchOptions {
	readonly now?: () => number;
	readonly probeRuntimes?: () => BioContextRuntimeAvailability;
}
type CondRes = { status: 304; etag?: string } | { status: 200; text: string; etag?: string };

async function openStores(agentDir: string) {
	const cacheDir = join(droneDir(agentDir), "cache");
	const [catalogPath, toolsPath] = [
		join(cacheDir, "biocontext-catalog.json"),
		join(cacheDir, "biocontext-tools-index.json"),
	];
	await assertNoSymlinkAncestors(catalogPath);
	for (const p of [catalogPath, toolsPath]) {
		const info = await lstat(p).catch((e: NodeJS.ErrnoException) =>
			e.code === "ENOENT" ? null : Promise.reject(e),
		);
		if (info?.isSymbolicLink()) throw new NshHostError("INVALID_PATH", "Refused symlink in BioContext cache");
	}
	const catalogStore = new JsonStore<CatalogDiskCache | null>({
		path: catalogPath,
		storageId: "agent-biocontext-catalog",
		defaultValue: () => null,
		mode: 0o600,
	});
	const toolsStore = new JsonStore<ToolsDiskIndex | null>({
		path: toolsPath,
		storageId: "agent-biocontext-tools-index",
		defaultValue: () => null,
		mode: 0o600,
	});
	return { catalogStore, toolsStore };
}

async function fetchCond(
	rawUrl: string,
	opts: SafeFetchOptions & { ifNoneMatch?: string; maxBytes: number },
): Promise<CondRes> {
	const start = assertSafeHttpsUrl(rawUrl);
	const fetchImpl = opts.fetchImpl ?? fetch;
	const headers: Record<string, string> = {
		"User-Agent": "Drone-NSH",
		Accept: "application/json",
		...(opts.ifNoneMatch ? { "If-None-Match": opts.ifNoneMatch } : {}),
	};
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15_000);
	const fetcher: HttpsDownloadFetcher = (url, init) =>
		fetchImpl(url, init).catch((e: unknown) => {
			throw new NshHostError("NETWORK_ERROR", e instanceof Error ? e.message : String(e));
		});
	try {
		const { response } = await followRedirects(start, {
			fetcher,
			headers,
			signal: ctrl.signal,
			maxRedirects: 5,
			beforeHop: async (u) => {
				const host = u.hostname.toLowerCase();
				if (host !== "biocontext.ai") throw new NshHostError("SSRF_BLOCKED", `Host not allowed: ${host}`);
				const addrs = opts.lookupImpl
					? await opts.lookupImpl(host)
					: (await dnsLookup(host, { all: true })).map((e) => e.address);
				const allowFake = !isIpLiteralHost(host) && host.includes(".");
				if (
					!addrs.length ||
					addrs.some((a) => isBlockedMcpHost(a) && !(allowFake && isProxyFakeIpAddress(a)))
				) {
					throw new NshHostError("SSRF_BLOCKED", `Blocked resolved address for ${host}`);
				}
			},
			validateRedirect: (loc, cur) => {
				let nextHref: string;
				try {
					nextHref = new URL(loc, cur).href;
				} catch {
					throw new NshHostError("INVALID_URL", "Malformed redirect URL");
				}
				return assertSafeHttpsUrl(nextHref);
			},
		});
		const etag = response.headers?.get("etag")?.trim() || undefined;
		if (response.status === 304) {
			await response.body?.cancel().catch(() => undefined);
			return { status: 304, etag: etag ?? opts.ifNoneMatch };
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			throw new NshHostError("HTTP_ERROR", `HTTP ${response.status ?? 0} from biocontext.ai`);
		}
		return { status: 200, text: (await readBoundedBytes(response, opts.maxBytes)).toString("utf8"), etag };
	} finally {
		clearTimeout(timer);
	}
}

async function syncFromRemote(
	stores: Awaited<ReturnType<typeof openStores>>,
	disk: CatalogDiskCache | null,
	opts: BioContextRegistryOptions,
	ts: number,
) {
	const [regRes, mcpRes] = await Promise.all([
		fetchCond(REGISTRY_URL, { ...opts, maxBytes: MAX_REMOTE_API_BYTES, ifNoneMatch: disk?.registryEtag }),
		fetchCond(MCP_URL, { ...opts, maxBytes: MAX_REMOTE_API_BYTES, ifNoneMatch: disk?.mcpEtag }),
	]);
	const fetchedAt = new Date(ts).toISOString();
	const toolsDisk = await stores.toolsStore.read();
	let toolsIndex = toolsDisk?.servers ?? {};
	let toolsEtag = toolsDisk?.toolsEtag ?? disk?.toolsEtag;
	let toolsUpdated = false;
	try {
		const tRes = await fetchCond(TOOLS_URL, { ...opts, maxBytes: MAX_TOOLS_BYTES, ifNoneMatch: toolsEtag });
		if (tRes.status === 200) {
			toolsIndex = compressBioContextToolsPayload(tRes.text);
			toolsEtag = tRes.etag;
			toolsUpdated = true;
			await stores.toolsStore.write({ version: 1, toolsEtag, updatedAt: fetchedAt, servers: toolsIndex });
		} else {
			toolsEtag = tRes.etag ?? toolsEtag;
		}
	} catch {
		// Retain existing local tools index on transient failure
	}
	const is304Hit = regRes.status === 304 && mcpRes.status === 304 && Boolean(disk?.items.length);
	const countsMap = toolsUpdated
		? new Map(Object.entries(toolsIndex).map(([k, v]) => [k.toLowerCase(), v.toolCount]))
		: null;
	const items = is304Hit
		? (disk?.items ?? []).map((it) => {
				if (!countsMap) return it;
				const nextCount = countsMap.get(it.id.toLowerCase()) ?? it.toolCount;
				const nextExp: "codemode" | "deferred" =
					nextCount >= 100 || it.id.toLowerCase() === "mims-harvard/tooluniverse" ? "codemode" : "deferred";
				return { ...it, toolCount: nextCount, defaultExposure: nextExp };
			})
		: joinBioContextRegistryAndMcp(
				regRes.status === 200
					? regRes.text
					: ((await fetchCond(REGISTRY_URL, { ...opts, maxBytes: MAX_REMOTE_API_BYTES })) as { text: string })
							.text,
				mcpRes.status === 200
					? mcpRes.text
					: ((await fetchCond(MCP_URL, { ...opts, maxBytes: MAX_REMOTE_API_BYTES })) as { text: string })
							.text,
				toolsIndex,
			);
	await stores.catalogStore.write({
		version: 1,
		registryEtag: regRes.etag ?? disk?.registryEtag,
		mcpEtag: mcpRes.etag ?? disk?.mcpEtag,
		toolsEtag,
		fetchedAt,
		expiresAt: ts + CACHE_TTL_MS,
		items,
	});
	return { items, cached: is304Hit && !toolsUpdated, fetchedAt };
}

export async function browseBioContextCatalog(
	ctx: NshHostContext,
	params?: BioContextBrowseParams,
	opts: BioContextRegistryOptions = {},
): Promise<BioContextBrowseResult> {
	const now = opts.now ?? Date.now;
	const runtimeAvailability = (opts.probeRuntimes ?? probeLocalRuntimes)();
	const stores = await openStores(ctx.agentDir);
	const disk = await stores.catalogStore.read();
	let items: readonly CachedBioContextItem[] = [];
	let [cached, offlineFallback, fetchedAt, warning] = [
		false,
		false,
		disk?.fetchedAt ?? null,
		null as string | null,
	];
	if (!params?.refresh && disk?.items.length && now() < disk.expiresAt) [items, cached] = [disk.items, true];
	else {
		try {
			({ items, cached, fetchedAt } = await syncFromRemote(stores, disk, opts, now()));
		} catch {
			[items, cached, offlineFallback, warning] = disk?.items.length
				? [disk.items, true, false, "BioContextAI 同步失败，已展示本地缓存目录"]
				: [BIOCONTEXT_OFFLINE_TOP_12, false, true, OFFLINE_WARN];
		}
	}
	const scope = params?.cwd ?? params?.projectCwd;
	const installed = mcpSettings(
		ctx.agentDir,
		scope ? resolveProjectScope(ctx, scope, ctx.agentDir) : undefined,
	).list();
	const hydrated = items.map((it) => {
		const url = it.url?.replace(/\/+$/, "").toLowerCase();
		const m = installed.find(
			(e) =>
				e.name.toLowerCase() === it.serverName.toLowerCase() ||
				Boolean(
					url &&
						"url" in e.config &&
						typeof e.config.url === "string" &&
						e.config.url.replace(/\/+$/, "").toLowerCase() === url,
				),
		);
		return { ...it, installed: Boolean(m), installedServerName: m?.name ?? null };
	});
	const filtered = filterBioContextCatalog(hydrated, params);
	return {
		items: filtered.items,
		directions: filtered.directions,
		totalCount: filtered.items.length,
		installableCount: filtered.installableCount,
		cloudCount: filtered.cloudCount,
		cached,
		offlineFallback,
		fetchedAt,
		warning,
		runtimeAvailability,
	};
}

export async function getBioContextServerTools(
	ctx: NshHostContext,
	rawParams: BioContextServerToolsParams | string,
): Promise<BioContextServerToolsResult> {
	const id = trimmedString(typeof rawParams === "string" ? rawParams : asRecord(rawParams)?.id);
	if (!id) throw new NshHostError("INVALID_ARGS", "BioContext server id is required");
	const { toolsStore } = await openStores(ctx.agentDir);
	const servers = (await toolsStore.read())?.servers ?? {};
	const entry =
		servers[id] ?? Object.entries(servers).find(([k]) => k.toLowerCase() === id.toLowerCase())?.[1];
	const [toolCount, tools] = [entry?.toolCount ?? 0, entry?.tools ?? []];
	return { id, toolCount, tools, truncated: toolCount > tools.length };
}
