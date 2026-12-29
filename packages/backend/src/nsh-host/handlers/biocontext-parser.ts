import { isSensitiveConnectorEnvKey } from "../../plugins/account-migration";
import type {
	BioContextBrowseParams,
	BioContextCatalogItem,
	BioContextDirectionMeta,
	BioContextToolSummary,
} from "../types";
import {
	BIOCONTEXT_DIRECTIONS,
	type CachedBioContextItem,
	classifyBioContextDirection,
} from "./biocontext-classifier";
import { resolveMcpServerName } from "./connectors-catalog-install";
import {
	asRecord,
	isBlockedConnectorVendor,
	safeHttps,
	slugify,
	trimmedString,
} from "./connectors-registry-parsers";
import { validateHttpsUrl } from "./mcp-validation";
import { isBlockedEnvKey, isBlockedMcpHost } from "./settings-guards";
import { safeJsonParse } from "./skills-fetch";
import { hasControlChars } from "./skills-security";

const UNSAFE_CMD_RE = /[;|&$`<>'"!?*]/;
const UNSAFE_SPEC_RE = /(?:file:|git\+|https?:\/\/|ssh:\/\/|ftp:\/\/|data:|javascript:)/i;
const SAFE_BIO_PYPI_RE =
	/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\[[A-Za-z0-9,_-]{1,32}\])?(?:@[A-Za-z0-9._-]{1,32}|==[0-9A-Za-z._-]{1,32})?$/;
const SAFE_BIO_NPM_RE =
	/^(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:@[A-Za-z0-9._-]{1,32})?$/;
const ALLOWED_BIO_CMDS = new Set(["uvx", "npx", "uv"]);
const BLOCKED_FLAGS = new Set(
	"-e --eval -p --print -r --require --import --loader -c --call --command --shell --exec --index-url --extra-index-url --registry".split(
		" ",
	),
);
const BLOCKED_INTERPRETERS = new Set(
	"python python3 sh bash zsh dash fish cmd cmd.exe powershell pwsh perl ruby".split(" "),
);

export function unwrapNpxMcpRemote(command: string, args: readonly string[]): string | null {
	if (command.trim().toLowerCase() !== "npx") return null;
	const candidate =
		args.length === 2 && args[0] === "mcp-remote"
			? args[1]
			: args.length === 3 && args[0] === "-y" && args[1] === "mcp-remote"
				? args[2]
				: undefined;
	if (!candidate) return null;
	try {
		const valid = validateHttpsUrl(candidate, { allowLoopback: false });
		return isBlockedMcpHost(new URL(valid).hostname) || isBlockedConnectorVendor([valid]) ? null : valid;
	} catch {
		return null;
	}
}

export function auditBioContextStdioConfig(
	command: string,
	args: readonly string[],
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
	const cmd = command.trim().toLowerCase();
	if (!ALLOWED_BIO_CMDS.has(cmd)) return { ok: false, reason: `Unsupported local command "${command}"` };
	if (args.length > 64) return { ok: false, reason: "Too many command arguments" };
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i] ?? "";
		if (!arg || hasControlChars(arg) || arg.length > 512 || arg.trim() !== arg)
			return { ok: false, reason: "Invalid command argument" };
		if (UNSAFE_CMD_RE.test(arg)) return { ok: false, reason: `Shell metacharacter blocked: ${arg}` };
		if (arg.includes("..")) return { ok: false, reason: `Path traversal blocked: ${arg}` };
		if (UNSAFE_SPEC_RE.test(arg)) return { ok: false, reason: `Unpinned URL or git clone blocked: ${arg}` };
		const flag = (arg.split("=")[0] ?? "").toLowerCase();
		if (BLOCKED_FLAGS.has(flag)) return { ok: false, reason: `Code-exec flag blocked: ${flag}` };
		const base = (arg.split(/[\\/]/).at(-1) ?? arg).toLowerCase();
		if (BLOCKED_INTERPRETERS.has(base)) return { ok: false, reason: `Interpreter blocked: ${base}` };
		const prev = i > 0 ? (args[i - 1] ?? "").toLowerCase() : "";
		if ((prev === "--from" || prev === "--with") && !SAFE_BIO_PYPI_RE.test(arg)) {
			return { ok: false, reason: `Unsafe package spec for ${prev}: ${arg}` };
		}
		if (
			cmd === "npx" &&
			!arg.startsWith("-") &&
			(i === 0 || (i === 1 && prev === "-y")) &&
			!SAFE_BIO_NPM_RE.test(arg)
		) {
			return { ok: false, reason: `Unsafe npm package spec: ${arg}` };
		}
	}
	return { ok: true };
}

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
	const envHints: string[] = [];
	const requiredSecretEnvKeys: string[] = [];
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
	const metaOnly = (): CachedBioContextItem => ({
		...base,
		installability: "metadata-only",
		installMode: "metadata-only",
		transport: null,
		authKind: "none",
	});
	const manual = (reason: string, authKind: "none" | "local-runtime"): CachedBioContextItem => ({
		...base,
		installability: "manual-review",
		installMode: "manual-review",
		manualReviewReason: reason,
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
	if (!mcp) return metaOnly();
	if (rawUrl) {
		try {
			return cloud(validateHttpsUrl(rawUrl, { allowLoopback: false }));
		} catch (err) {
			return manual(err instanceof Error ? err.message : "Invalid HTTPS URL", "none");
		}
	}
	const unwrapped = rawCmd ? unwrapNpxMcpRemote(rawCmd, rawArgs) : null;
	if (unwrapped) return cloud(unwrapped, true);
	if (!rawCmd) return metaOnly();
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
		: manual(audit.reason, "local-runtime");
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

export function filterBioContextCatalog(
	hydrated: readonly BioContextCatalogItem[],
	params?: BioContextBrowseParams,
): {
	readonly items: readonly BioContextCatalogItem[];
	readonly directions: readonly BioContextDirectionMeta[];
	readonly installableCount: number;
	readonly cloudCount: number;
} {
	const visible = params?.includeMetadataOnly
		? hydrated
		: hydrated.filter((i) => i.installability !== "metadata-only");
	const counts = new Map<string, number>();
	for (const i of visible) counts.set(i.direction, (counts.get(i.direction) ?? 0) + 1);
	const q = (params?.query ?? "").trim().toLowerCase().slice(0, 120);
	const items = visible.filter(
		(i) =>
			(!params?.cloudOnly || i.installMode === "cloud-https") &&
			(!params?.direction || params.direction === "all" || i.direction === params.direction) &&
			(!q ||
				[i.id, i.name, i.description, i.license, ...(i.keywords ?? [])].join(" ").toLowerCase().includes(q)),
	);
	return {
		items,
		directions: BIOCONTEXT_DIRECTIONS.map(({ id, labelZh, labelEn }) => ({
			id,
			labelZh,
			labelEn,
			count: counts.get(id) ?? 0,
		})),
		installableCount: visible.filter((i) => i.installability === "installable").length,
		cloudCount: visible.filter((i) => i.installMode === "cloud-https").length,
	};
}
