import type {
	ConnectorAccessMode,
	ConnectorAuthKind,
	ConnectorCatalogSourceId,
	ConnectorCategory,
} from "../types";
import type { RawConnectorCatalogItem } from "./connectors-catalog-data";
import { isBlockedEnvKey, isBlockedMcpHost, isPrototypeKey } from "./settings-guards";
import { safeJsonParse } from "./skills-fetch";
import { hasControlChars } from "./skills-security";

const UNSAFE_CMD_RE = /[;|&$`<>'"!?*]/;
const CMD_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const SAFE_NPM_PKG_RE = /^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_PYPI_PKG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const ALLOWED_REGISTRY_STDIO_COMMANDS = new Set([
	"uvx",
	"npx",
	"bunx",
	"deno",
	"node",
	"python",
	"python3",
	"docker",
]);
const BLOCKED_REGISTRY_FLAGS = new Set([
	"-e",
	"--eval",
	"-p",
	"--print",
	"-r",
	"--require",
	"--import",
	"--loader",
	"--experimental-loader",
	"-c",
	"--call",
	"--command",
	"--shell",
	"--exec",
	"--index-url",
	"--extra-index-url",
	"--default-index",
	"--registry",
	"--privileged",
	"-v",
	"--volume",
	"--mount",
	"--net",
	"--network",
]);
const UNSAFE_ARG_SPEC_RE = /(?:file:|git\+|https?:\/\/|ssh:\/\/|ftp:\/\/|data:|javascript:)/i;

function isUnsafeRegistryArg(arg: unknown): boolean {
	if (typeof arg !== "string" || !arg || hasControlChars(arg) || arg.length > 512) return true;
	const trimmed = arg.trim();
	if (trimmed !== arg || UNSAFE_CMD_RE.test(arg) || CMD_TRAVERSAL_RE.test(arg)) return true;
	if (UNSAFE_ARG_SPEC_RE.test(arg)) return true;
	const flagName = (arg.split("=")[0] ?? "").toLowerCase();
	return BLOCKED_REGISTRY_FLAGS.has(flagName);
}

interface ItemBase {
	readonly id: string;
	readonly name: string;
	readonly description: string;
	readonly sourceId: ConnectorCatalogSourceId;
	readonly category: ConnectorCategory;
	readonly accessMode: ConnectorAccessMode;
	readonly license: string;
	readonly homepage: string;
	readonly stars?: number;
}

const BLOCKED_CONNECTOR_VENDOR_RE = /(?:^|[\s/:@._-])augmented-nature(?:$|[\s/:@._-])/iu;

export function isBlockedConnectorVendor(fields: readonly (string | null | undefined)[]): boolean {
	return fields.some((field) => typeof field === "string" && BLOCKED_CONNECTOR_VENDOR_RE.test(field));
}

export const asRecord = (v: unknown): Record<string, unknown> | null =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

export const trimmedString = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function safeHttps(raw: unknown, allowQuery = false): string | null {
	const value = trimmedString(raw);
	if (!value) return null;
	try {
		const parsed = new URL(value);
		if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
		if (!allowQuery && (parsed.search || parsed.hash)) return null;
		return isBlockedMcpHost(parsed.hostname) ? null : parsed.href;
	} catch {
		return null;
	}
}

export function slugify(raw: string, fallback: string): string {
	const cleaned = raw
		.toLowerCase()
		.replaceAll(/[^a-z0-9_-]+/g, "-")
		.replaceAll(/^-+|-+$/g, "")
		.slice(0, 64);
	return cleaned && !isPrototypeKey(cleaned) ? cleaned : fallback;
}

function extractEnvHints(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const keys = raw
		.slice(0, 16)
		.map((e) => (typeof e === "string" ? e.trim() : trimmedString(asRecord(e)?.name)))
		.filter((n) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(n) && !isBlockedEnvKey(n));
	return keys.length ? [...new Set(keys)] : undefined;
}

function dedupeById(items: RawConnectorCatalogItem[]): RawConnectorCatalogItem[] {
	const seen = new Set<string>();
	return items.filter((item) => {
		if (seen.has(item.id)) return false;
		seen.add(item.id);
		return true;
	});
}

function makeStdioItem(
	base: ItemBase,
	command: string,
	args: string[],
	envHints: string[] | undefined,
	defaultAuth: ConnectorAuthKind,
): RawConnectorCatalogItem {
	return {
		...base,
		transport: "stdio",
		command,
		...(args.length ? { args } : {}),
		...(envHints ? { envHints } : {}),
		defaultExposure: "deferred",
		authKind: envHints?.length ? "api-key" : defaultAuth,
	};
}

function parseBioContextItem(raw: unknown, idx: number): RawConnectorCatalogItem | null {
	const outer = asRecord(raw);
	const rec = asRecord(outer?.item) ?? outer;
	const name = trimmedString(rec?.name);
	if (!rec || !name) return null;
	const repoField = trimmedString(rec.codeRepository ?? rec.repository ?? asRecord(rec.repository)?.url);
	const rawId = trimmedString(rec.id ?? rec.identifier ?? rec["@id"]);
	const rawUrl = trimmedString(rec.url ?? rec.endpoint ?? rec.mcpUrl);
	if (isBlockedConnectorVendor([rawId, name, repoField, trimmedString(rec.homepage), rawUrl])) return null;
	const rawLicense =
		typeof rec.license === "string"
			? rec.license.trim()
			: trimmedString(asRecord(rec.license)?.name ?? asRecord(rec.license)?.identifier);
	const base: ItemBase = {
		id: slugify(rawId || name, `biocontext-${idx}`),
		name,
		description: trimmedString(rec.description) || name,
		sourceId: "biocontext-registry",
		category: "biomedical",
		accessMode: rec.accessMode === "read-write" ? "read-write" : "read-only",
		license: rawLicense || "BSD-3-Clause",
		homepage: safeHttps(rec.homepage ?? repoField, true) ?? "https://biocontext.ai",
	};
	const url = safeHttps(rawUrl);
	if (url) {
		const authKind: ConnectorAuthKind =
			rec.authKind === "oauth" ? "oauth" : rec.authKind === "api-key" ? "api-key" : "none";
		return { ...base, transport: "streamable-http", url, defaultExposure: "deferred", authKind };
	}
	const cmd = trimmedString(rec.command);
	const args = Array.isArray(rec.args) ? rec.args : [];
	if (
		cmd &&
		cmd.length <= 256 &&
		!cmd.startsWith("-") &&
		!hasControlChars(cmd) &&
		!UNSAFE_CMD_RE.test(cmd) &&
		!CMD_TRAVERSAL_RE.test(cmd) &&
		ALLOWED_REGISTRY_STDIO_COMMANDS.has(cmd.toLowerCase()) &&
		args.length <= 64 &&
		!args.some(isUnsafeRegistryArg)
	) {
		return makeStdioItem(base, cmd, args as string[], extractEnvHints(rec.envHints ?? rec.env), "none");
	}
	const pkg = Array.isArray(rec.packages) ? parseOfficialStdio(rec.packages) : null;
	return pkg ? makeStdioItem(base, pkg.command, pkg.args, pkg.envHints, "local-runtime") : null;
}

export function parseBioContextRegistryPayload(rawText: string): RawConnectorCatalogItem[] {
	const parsed = safeJsonParse<unknown>(rawText);
	const rec = asRecord(parsed);
	const list = Array.isArray(parsed)
		? parsed
		: Array.isArray(rec?.["@graph"])
			? rec["@graph"]
			: Array.isArray(rec?.itemListElement)
				? rec.itemListElement
				: Array.isArray(rec?.servers)
					? rec.servers
					: Array.isArray(rec?.items)
						? rec.items
						: [];
	return dedupeById(
		list
			.slice(0, 200)
			.map(parseBioContextItem)
			.filter((i): i is RawConnectorCatalogItem => i !== null),
	);
}

function parseOfficialStdio(packages: unknown[]) {
	for (const pkg of packages) {
		const rec = asRecord(pkg);
		const id = trimmedString(rec?.identifier);
		if (!rec || !id || id.includes("..")) continue;
		const regType = trimmedString(rec.registryType ?? rec.registry_type).toLowerCase();
		const envHints = extractEnvHints(rec.environmentVariables ?? rec.environment_variables);
		if (regType === "npm" && SAFE_NPM_PKG_RE.test(id)) return { command: "npx", args: ["-y", id], envHints };
		if (regType === "pypi" && SAFE_PYPI_PKG_RE.test(id)) return { command: "uvx", args: [id], envHints };
	}
	return null;
}

function extractGithubMeta(outer: Record<string, unknown> | null, rec: Record<string, unknown>) {
	const metaContainers = [
		asRecord(outer?._meta),
		asRecord(rec._meta),
		asRecord(outer?.github),
		asRecord(rec.github),
	].filter((c): c is Record<string, unknown> => Boolean(c));
	const candidates: Record<string, unknown>[] = [...metaContainers];
	for (const container of metaContainers) {
		for (const val of Object.values(container)) {
			const nested = asRecord(val);
			if (nested) {
				candidates.push(nested);
				const gh = asRecord(nested.github);
				if (gh) candidates.push(gh);
			}
		}
	}
	let stars: number | undefined;
	let license = "";
	let repoUrl = "";
	for (const c of candidates) {
		if (stars === undefined && typeof c.stargazerCount === "number" && Number.isFinite(c.stargazerCount)) {
			stars = c.stargazerCount;
		} else if (stars === undefined && typeof c.stars === "number" && Number.isFinite(c.stars)) {
			stars = c.stars;
		}
		if (!license) {
			license =
				trimmedString(c.license) || trimmedString(asRecord(c.license)?.spdxId ?? asRecord(c.license)?.name);
		}
		if (!repoUrl) {
			const nwo = trimmedString(c.nameWithOwner);
			if (nwo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(nwo)) repoUrl = `https://github.com/${nwo}`;
		}
	}
	return { stars, license, repoUrl };
}

function parseRegistryServer(
	raw: unknown,
	idx: number,
	sourceId: "official-mcp-registry" | "github-mcp-registry",
): RawConnectorCatalogItem | null {
	const outer = asRecord(raw);
	const rec = asRecord(outer?.server) ?? outer;
	const rawName = trimmedString(rec?.name);
	const name = trimmedString(rec?.title) || rawName;
	if (!rec || !name) return null;
	const repoUrl = safeHttps(asRecord(rec.repository)?.url, true);
	const ghMeta = sourceId === "github-mcp-registry" ? extractGithubMeta(outer, rec) : null;
	const effectiveRepo = repoUrl ?? safeHttps(ghMeta?.repoUrl, true);
	const homepage =
		safeHttps(rec.websiteUrl, true) ??
		effectiveRepo ??
		(sourceId === "github-mcp-registry"
			? "https://github.com/mcp"
			: "https://registry.modelcontextprotocol.io");
	if (isBlockedConnectorVendor([rawName, name, effectiveRepo, homepage])) return null;
	const pkg = Array.isArray(rec.packages) ? parseOfficialStdio(rec.packages) : null;
	if (sourceId === "official-mcp-registry" && !effectiveRepo && !pkg) return null;
	const base: ItemBase = {
		id: slugify(rawName || name, `${sourceId === "github-mcp-registry" ? "gh-mcp" : "mcp"}-${idx}`),
		name,
		description: trimmedString(rec.description) || name,
		sourceId,
		category: "workspace",
		accessMode: "read-only",
		license: ghMeta?.license || "See upstream",
		homepage,
		...(ghMeta?.stars !== undefined ? { stars: ghMeta.stars } : {}),
	};
	for (const remote of Array.isArray(rec.remotes) ? rec.remotes : []) {
		const url = safeHttps(asRecord(remote)?.url);
		if (url && !isBlockedConnectorVendor([url])) {
			return { ...base, transport: "streamable-http", url, defaultExposure: "deferred", authKind: "oauth" };
		}
	}
	return pkg ? makeStdioItem(base, pkg.command, pkg.args, pkg.envHints, "local-runtime") : null;
}

export function parseOfficialRegistryPayload(rawText: string): RawConnectorCatalogItem[] {
	const servers = asRecord(safeJsonParse<unknown>(rawText))?.servers;
	return Array.isArray(servers)
		? dedupeById(
				servers
					.slice(0, 100)
					.map((entry, idx) => parseRegistryServer(entry, idx, "official-mcp-registry"))
					.filter((i): i is RawConnectorCatalogItem => i !== null),
			)
		: [];
}

export function parseGithubMcpRegistryPayload(rawText: string): RawConnectorCatalogItem[] {
	const servers = asRecord(safeJsonParse<unknown>(rawText))?.servers;
	return Array.isArray(servers)
		? dedupeById(
				servers
					.slice(0, 100)
					.map((entry, idx) => parseRegistryServer(entry, idx, "github-mcp-registry"))
					.filter((i): i is RawConnectorCatalogItem => i !== null),
			)
		: [];
}
