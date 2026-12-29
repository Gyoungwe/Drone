import { isSensitiveConnectorEnvKey } from "../../plugins/account-migration";
import type { BioContextToolSummary } from "../types";
import { type CachedBioContextItem, classifyBioContextDirection } from "./biocontext-classifier";
import { auditBioContextStdioConfig, unwrapNpxMcpRemote } from "./biocontext-stdio-audit";
import { resolveMcpServerName } from "./connectors-catalog-install";
import {
	asRecord,
	isBlockedConnectorVendor,
	safeHttps,
	slugify,
	trimmedString,
} from "./connectors-registry-parsers";
import { validateHttpsUrl } from "./mcp-validation";
import { isBlockedEnvKey } from "./settings-guards";
import { safeJsonParse } from "./skills-fetch";

export { auditBioContextStdioConfig, unwrapNpxMcpRemote } from "./biocontext-stdio-audit";

export interface BioContextToolsSummaryEntry {
	readonly toolCount: number;
	readonly tools: readonly BioContextToolSummary[];
}

export function compressBioContextToolsPayload(rawText: string): Record<string, BioContextToolsSummaryEntry> {
	const parsed = safeJsonParse<unknown>(rawText);
	const out: Record<string, BioContextToolsSummaryEntry> = {};
	const add = (rawId: string, rawList: unknown): void => {
		const id = rawId.trim();
		const list = Array.isArray(rawList) ? rawList : (asRecord(rawList)?.tools as unknown[] | undefined);
		if (!id || !Array.isArray(list)) return;
		const limit = list.length >= 100 || id.toLowerCase() === "mims-harvard/tooluniverse" ? 40 : 60;
		const tools: BioContextToolSummary[] = [];
		for (const item of list.slice(0, limit)) {
			const t = asRecord(item);
			const name = trimmedString(t?.name);
			if (!name) continue;
			tools.push({
				name: name.slice(0, 120),
				description: trimmedString(t?.description).replaceAll(/\s+/g, " ").slice(0, 120),
			});
		}
		out[id] = { toolCount: list.length, tools };
	};
	if (Array.isArray(parsed)) {
		for (const entry of parsed) {
			const e = asRecord(entry);
			add(trimmedString(e?.identifier ?? e?.id), e?.tools);
		}
	} else {
		const rec = asRecord(parsed);
		for (const [k, v] of Object.entries(asRecord(rec?.servers ?? rec?.mcpServers) ?? rec ?? {})) add(k, v);
	}
	return out;
}

function partitionBioContextEnv(rawEnv: unknown) {
	const rec = asRecord(rawEnv);
	if (!rec) return {};
	const [envHints, requiredSecretEnvKeys]: [string[], string[]] = [[], []];
	const benignEnvDefaults: Record<string, string> = {};
	for (const [k, v] of Object.entries(rec)) {
		if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) || isBlockedEnvKey(k)) continue;
		envHints.push(k);
		if (isSensitiveConnectorEnvKey(k)) requiredSecretEnvKeys.push(k);
		else if (typeof v === "string" && v.length <= 256) benignEnvDefaults[k] = v;
	}
	return {
		...(envHints.length ? { envHints } : {}),
		...(requiredSecretEnvKeys.length ? { requiredSecretEnvKeys } : {}),
		...(Object.keys(benignEnvDefaults).length ? { benignEnvDefaults } : {}),
	};
}

function resolveBioContextTransport(
	base: Omit<CachedBioContextItem, "installability" | "installMode" | "transport" | "authKind">,
	mcp: Record<string, unknown> | undefined,
	rawUrl: string,
	rawCmd: string,
	rawArgs: readonly string[],
	hasSecret: boolean,
): CachedBioContextItem {
	const fail = (
		mode: "metadata-only" | "manual-review",
		authKind: "none" | "local-runtime",
		reason?: string,
	): CachedBioContextItem => ({
		...base,
		installability: mode,
		installMode: mode,
		...(reason ? { manualReviewReason: reason } : {}),
		transport: null,
		authKind,
	});
	const cloud = (url: string, unwrapped?: boolean): CachedBioContextItem => ({
		...base,
		installability: "installable",
		installMode: "cloud-https",
		transport: "streamable-http",
		url,
		...(unwrapped ? { unwrappedFromMcpRemote: true } : {}),
		authKind: hasSecret ? "api-key" : "none",
	});
	if (!mcp) return fail("metadata-only", "none");
	if (rawUrl) {
		try {
			return cloud(validateHttpsUrl(rawUrl, { allowLoopback: false }));
		} catch (err) {
			return fail("manual-review", "none", err instanceof Error ? err.message : "Invalid HTTPS URL");
		}
	}
	const unwrapped = rawCmd ? unwrapNpxMcpRemote(rawCmd, rawArgs) : null;
	if (unwrapped) return cloud(unwrapped, true);
	if (!rawCmd) return fail("metadata-only", "none");
	const audit = auditBioContextStdioConfig(rawCmd, rawArgs);
	return audit.ok
		? {
				...base,
				installability: "installable",
				installMode: "local-stdio",
				transport: "stdio",
				command: rawCmd,
				...(rawArgs.length ? { args: rawArgs } : {}),
				authKind: hasSecret ? "api-key" : "local-runtime",
			}
		: fail("manual-review", "local-runtime", audit.reason);
}

function buildJoinedItem(
	item: Record<string, unknown>,
	idx: number,
	mcp: Record<string, unknown> | undefined,
	toolCount: number,
): CachedBioContextItem | null {
	const name = trimmedString(item.name);
	if (!name) return null;
	const id = trimmedString(item.identifier ?? item.id ?? item["@id"]) || slugify(name, `biocontext-${idx}`);
	const repo = trimmedString(item.codeRepository ?? item.repository ?? asRecord(item.repository)?.url);
	const homepage = safeHttps(item.homepage ?? item.url ?? repo, true) ?? "https://biocontext.ai";
	const rawUrl = trimmedString(mcp?.url);
	const rawCmd = trimmedString(mcp?.command);
	const rawArgs = Array.isArray(mcp?.args) ? mcp.args.filter((a): a is string => typeof a === "string") : [];
	if (isBlockedConnectorVendor([id, name, repo, homepage, rawUrl, rawCmd, ...rawArgs])) return null;
	const description = trimmedString(item.description) || name;
	const kw = Array.isArray(item.keywords)
		? item.keywords.map(trimmedString).filter(Boolean).slice(0, 20)
		: undefined;
	const license =
		typeof item.license === "string"
			? item.license.trim()
			: trimmedString(asRecord(item.license)?.name) || "See upstream";
	const envInfo = mcp ? partitionBioContextEnv(mcp.env) : {};
	const base = {
		id,
		serverName: resolveMcpServerName(slugify(id, `biocontext-${idx}`), undefined),
		name,
		description,
		direction: classifyBioContextDirection({ identifier: id, name, description, keywords: kw }),
		defaultExposure: (toolCount >= 100 || id.toLowerCase() === "mims-harvard/tooluniverse"
			? "codemode"
			: "deferred") as "codemode" | "deferred",
		license,
		homepage,
		...(repo ? { codeRepository: repo } : {}),
		...(kw?.length ? { keywords: kw } : {}),
		...envInfo,
		toolCount,
	};
	return resolveBioContextTransport(
		base,
		mcp,
		rawUrl,
		rawCmd,
		rawArgs,
		Boolean(envInfo.requiredSecretEnvKeys?.length),
	);
}

export function joinBioContextRegistryAndMcp(
	registryText: string,
	mcpText: string,
	toolsIndex: Readonly<Record<string, { readonly toolCount: number }>>,
): CachedBioContextItem[] {
	const parsed = safeJsonParse<unknown>(registryText);
	const rec = asRecord(parsed);
	const list = (
		Array.isArray(parsed) ? parsed : (rec?.["@graph"] ?? rec?.itemListElement ?? rec?.servers ?? rec?.items)
	) as unknown[];
	if (!Array.isArray(list)) return [];
	const mcpParsed = asRecord(safeJsonParse<unknown>(mcpText));
	const mcpMap = new Map(
		Object.entries(asRecord(mcpParsed?.mcpServers ?? mcpParsed?.servers) ?? mcpParsed ?? {}).map(([k, v]) => [
			k.trim().toLowerCase(),
			asRecord(v),
		]),
	);
	const counts = new Map(Object.entries(toolsIndex).map(([k, v]) => [k.toLowerCase(), v.toolCount]));
	const seen = new Set<string>();
	const out: CachedBioContextItem[] = [];
	for (let i = 0; i < list.length && i < 500; i += 1) {
		const outer = asRecord(list[i]);
		const item = asRecord(outer?.item) ?? outer;
		if (!item) continue;
		const key = (
			trimmedString(item.identifier ?? item.id ?? item["@id"]) || trimmedString(item.name)
		).toLowerCase();
		if (!key || seen.has(key)) continue;
		const built = buildJoinedItem(item, i, mcpMap.get(key) ?? undefined, counts.get(key) ?? 0);
		if (built) {
			seen.add(key);
			out.push(built);
		}
	}
	return out;
}
