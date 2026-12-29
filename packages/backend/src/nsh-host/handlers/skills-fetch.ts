import { lookup as dnsLookup } from "node:dns/promises";
import { basename } from "node:path";
import { followRedirects, type HttpsDownloadFetcher, readBoundedBytes } from "../../https-download";
import { NshHostError } from "../types";
import {
	isBlockedMcpHost,
	isIpLiteralHost,
	isProxyFakeIpAddress,
	sanitizeSecretText,
} from "./settings-guards";
import { pluginMarker, pluginPath } from "./skills-plugin-source";
import {
	assertSafeBundleRelativePath,
	assertUniqueBundlePaths,
	DRONE_SOURCE_LOCK_FILENAME,
	hasControlChars,
	isAllowedSkillBundlePath,
	isTextBuffer,
	MAX_BUNDLE_FILE_BYTES,
	MAX_BUNDLE_FILES,
	MAX_BUNDLE_TOTAL_BYTES,
	type ScannableBundleFile,
	sha256Hex,
} from "./skills-security";
export const MAX_REMOTE_API_BYTES = 2 * 1024 * 1024;
export type DnsLookupFn = (hostname: string) => Promise<readonly string[]>;

export interface SafeFetchOptions {
	readonly maxBytes?: number;
	readonly timeoutMs?: number;
	readonly accept?: string;
	readonly ifNoneMatch?: string;
	readonly allowedHosts?: readonly string[];
	readonly fetchImpl?: typeof fetch;
	readonly lookupImpl?: DnsLookupFn;
}

export interface FetchedSkillBundle {
	readonly sourceUrl: string;
	readonly sourceRepo?: string;
	readonly subdirPath: string;
	readonly ref?: string;
	readonly commitSha?: string;
	readonly files: ScannableBundleFile[];
	readonly skippedUnsupported: string[];
}

const GITHUB_API_ORIGIN = "https://api.github.com";
const SAFE_BEARER_TOKEN_RE = /^[\x21-\x7e]{1,512}$/u;
const readSafeGithubToken = () =>
	[process.env.GITHUB_TOKEN, process.env.GH_TOKEN]
		.map((r) => r?.trim() ?? "")
		.find((v) => SAFE_BEARER_TOKEN_RE.test(v)) ?? "";
const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_REPO_SEG_RE = /^[A-Za-z0-9_.-]+$/u;
const SHORTHAND_RE = /^([^/\s@]+)\/([^/\s@]+)@([^\s@]+)$/u;
const HEX_SHA_RE = /^[0-9a-f]{40}$/iu;

export function safeJsonParse<T = unknown>(raw: string): T {
	return JSON.parse(raw, (k, v) => (UNSAFE_JSON_KEYS.has(k) ? undefined : v)) as T;
}

const isSafeRepoSeg = (s: string) => SAFE_REPO_SEG_RE.test(s) && s !== "." && s !== ".." && !s.includes("..");

export function isSafeGitRef(ref: string): boolean {
	return Boolean(
		ref &&
			ref.length <= 128 &&
			ref !== "." &&
			!ref.includes("..") &&
			!ref.startsWith("-") &&
			!ref.startsWith("/") &&
			!ref.endsWith("/") &&
			!ref.endsWith(".") &&
			!ref.includes("//") &&
			!hasControlChars(ref) &&
			!/[\s\\?#~^:*[\]]|@\{/u.test(ref),
	);
}

export function assertSafeHttpsUrl(rawUrl: string): URL {
	const trimmed = rawUrl.trim();
	if (!trimmed || hasControlChars(trimmed)) throw new NshHostError("INVALID_URL", "Invalid remote URL");
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new NshHostError("INVALID_URL", "Malformed remote URL");
	}
	if (
		parsed.protocol !== "https:" ||
		parsed.username ||
		parsed.password ||
		isBlockedMcpHost(parsed.hostname)
	) {
		throw new NshHostError("SSRF_BLOCKED", `Blocked unsafe remote URL host: ${parsed.hostname || trimmed}`);
	}
	const rawPath = trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/u, "").split(/[?#]/u)[0] ?? "";
	if (/(?:^|\/|%2f)(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:\/|%2f|$)|%5c|\\/iu.test(rawPath)) {
		throw new NshHostError("INVALID_URL", "Unsafe path traversal segment in URL");
	}
	return parsed;
}

async function assertSafeDns(hostname: string, lookupImpl?: DnsLookupFn): Promise<void> {
	if (isBlockedMcpHost(hostname)) throw new NshHostError("SSRF_BLOCKED", `Blocked host: ${hostname}`);
	const cleanHost = hostname.trim().toLowerCase().replace(/\.+$/, "");
	const allowFakeIp = !isIpLiteralHost(cleanHost) && cleanHost.includes(".");
	let addresses: readonly string[];
	try {
		addresses = lookupImpl
			? await lookupImpl(hostname)
			: (await dnsLookup(hostname, { all: true })).map((e) => e.address);
	} catch (err) {
		throw new NshHostError(
			"NETWORK_ERROR",
			sanitizeSecretText(err instanceof Error ? err.message : String(err), "DNS lookup failed"),
		);
	}
	if (addresses.length === 0) throw new NshHostError("NETWORK_ERROR", `Empty DNS lookup for ${hostname}`);
	for (const addr of addresses) {
		if (isBlockedMcpHost(addr) && !(allowFakeIp && isProxyFakeIpAddress(addr)))
			throw new NshHostError("SSRF_BLOCKED", `Blocked resolved address for ${hostname}`);
	}
}

export async function fetchSafeHttpsBuffer(
	rawUrl: string,
	options: SafeFetchOptions = {},
): Promise<{ buffer: Buffer; url: string; status: number; etag?: string }> {
	const maxBytes = options.maxBytes ?? MAX_REMOTE_API_BYTES;
	const fetchImpl = options.fetchImpl ?? fetch;
	const ghToken = readSafeGithubToken();
	const start = assertSafeHttpsUrl(rawUrl);
	const allowedHosts = options.allowedHosts?.map((h) => h.toLowerCase());
	const baseHeaders: Record<string, string> = { "User-Agent": "Drone-NSH" };
	if (options.accept) baseHeaders.Accept = options.accept;
	if (options.ifNoneMatch) baseHeaders["If-None-Match"] = options.ifNoneMatch;
	if (ghToken && start.origin === GITHUB_API_ORIGIN) baseHeaders.Authorization = `Bearer ${ghToken}`;

	const safeFetcher: HttpsDownloadFetcher = async (url, init) => {
		try {
			return await fetchImpl(url, init);
		} catch (err) {
			const msg = sanitizeSecretText(err instanceof Error ? err.message : String(err), "Fetch failed", [
				ghToken,
			]);
			throw new NshHostError("NETWORK_ERROR", msg);
		}
	};

	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), options.timeoutMs ?? 15_000);
	try {
		const { response, url } = await followRedirects(start, {
			fetcher: safeFetcher,
			headers: baseHeaders,
			signal: ctrl.signal,
			maxRedirects: 5,
			beforeHop: async (currentUrl) => {
				if (allowedHosts && !allowedHosts.includes(currentUrl.hostname.toLowerCase())) {
					throw new NshHostError("SSRF_BLOCKED", `Host not in allowlist: ${currentUrl.hostname}`);
				}
				await assertSafeDns(currentUrl.hostname, options.lookupImpl);
			},
			resolveHeaders: (_url, hop, hopHeaders) => {
				if (hop === 0) return hopHeaders;
				const { Authorization: _drop, ...rest } = hopHeaders;
				return rest;
			},
			validateRedirect: (loc, currentUrl) => {
				let nextHref: string;
				try {
					nextHref = new URL(loc, currentUrl).href;
				} catch {
					throw new NshHostError("INVALID_URL", "Malformed redirect URL");
				}
				return assertSafeHttpsUrl(nextHref);
			},
			missingLocationError: () => new NshHostError("NETWORK_ERROR", "Too many redirects"),
			tooManyRedirectsError: () => new NshHostError("NETWORK_ERROR", "Too many redirects"),
		});
		const etag = response.headers?.get("etag")?.trim() || undefined;
		if (response.status === 304) {
			await response.body?.cancel().catch(() => undefined);
			return { buffer: Buffer.alloc(0), url: url.href, status: 304, ...(etag ? { etag } : {}) };
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			throw new NshHostError("HTTP_ERROR", `HTTP ${response.status ?? 0} from ${url.hostname}`);
		}
		const buffer = await readBoundedBytes(
			response,
			maxBytes,
			() => new NshHostError("RESPONSE_TOO_LARGE", `Remote response exceeds ${maxBytes} byte limit.`),
		);
		return { buffer, url: url.href, status: response.status ?? 200, ...(etag ? { etag } : {}) };
	} finally {
		clearTimeout(timer);
	}
}

interface GitHubSpec {
	owner: string;
	repo: string;
	ref: string;
	subdirCandidates: string[];
}

function parseGitHubSpec(source: string): GitHubSpec | undefined {
	const trimmed = source.trim();
	const m = SHORTHAND_RE.exec(trimmed);
	if (m) {
		const [, owner = "", rawRepo = "", rawSkill = ""] = m;
		const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
		if (!isSafeRepoSeg(owner) || !isSafeRepoSeg(repo)) {
			throw new NshHostError("INVALID_ARGS", `Unsafe skill repository shorthand: ${trimmed}`);
		}
		const cleanSkill = assertSafeBundleRelativePath(rawSkill);
		const candidates = cleanSkill.startsWith("skills/") ? [cleanSkill] : [`skills/${cleanSkill}`, cleanSkill];
		return { owner, repo, ref: "HEAD", subdirCandidates: candidates };
	}
	if (/^npm:/iu.test(trimmed)) {
		throw new NshHostError(
			"INVALID_ARGS",
			"Pi npm packages cannot be installed via skill bundle installer; use Pi package management.",
		);
	}
	if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed)) return undefined;
	const parsed = assertSafeHttpsUrl(trimmed);
	if (parsed.hostname.toLowerCase() !== "github.com") return undefined;
	const parts = parsed.pathname
		.split("/")
		.filter(Boolean)
		.map((p) => {
			try {
				return decodeURIComponent(p);
			} catch {
				throw new NshHostError("INVALID_URL", "Malformed percent-encoding in GitHub URL");
			}
		});
	const [owner, rawRepo, mode, ref, ...rest] = parts;
	const rootRepo = rawRepo?.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
	if (owner && rootRepo && !mode && isSafeRepoSeg(owner) && isSafeRepoSeg(rootRepo))
		return { owner, repo: rootRepo, ref: "HEAD", subdirCandidates: [""] };
	if ((mode !== "tree" && mode !== "blob") || !owner || !rawRepo || !ref) return undefined;
	const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
	if (!isSafeRepoSeg(owner) || !isSafeRepoSeg(repo) || !isSafeGitRef(ref)) {
		throw new NshHostError("INVALID_URL", `Unsafe GitHub repository or ref: ${trimmed}`);
	}
	const subdirParts = mode === "blob" && rest.at(-1) === "SKILL.md" ? rest.slice(0, -1) : rest;
	if (!subdirParts.length) return { owner, repo, ref, subdirCandidates: [""] };
	return { owner, repo, ref, subdirCandidates: [assertSafeBundleRelativePath(subdirParts.join("/"))] };
}

async function resolveCommitSha(spec: GitHubSpec, opts: SafeFetchOptions): Promise<string | undefined> {
	if (HEX_SHA_RE.test(spec.ref)) return spec.ref.toLowerCase();
	const url = `https://api.github.com/repos/${spec.owner}/${spec.repo}/commits/${encodeURIComponent(spec.ref)}`;
	try {
		const { buffer } = await fetchSafeHttpsBuffer(url, {
			...opts,
			maxBytes: 512 * 1024,
			accept: "application/vnd.github+json",
		});
		const parsed = safeJsonParse<{ sha?: unknown }>(buffer.toString("utf8"));
		return typeof parsed.sha === "string" && HEX_SHA_RE.test(parsed.sha)
			? parsed.sha.toLowerCase()
			: undefined;
	} catch {
		return undefined;
	}
}

type TreeEntry = { path?: string; type?: string; mode?: string; size?: number };

export function selectTreeEntries(tree: readonly TreeEntry[], subdir: string) {
	const prefix = subdir ? `${subdir}/` : "";
	const plugin = !tree.some((entry) => entry.path === `${prefix}SKILL.md`);
	const selected: Array<{ fullPath: string; relPath: string }> = [];
	const skippedUnsupported: string[] = [];
	let declaredTotal = 0;
	for (const entry of tree) {
		if (!entry.path?.startsWith(prefix)) continue;
		const relPath = entry.path.slice(prefix.length);
		if (entry.mode === "120000")
			throw new NshHostError("INVALID_PATH", `Refused symlink in remote bundle: ${relPath}`);
		if (entry.type !== "blob") continue;
		if (basename(relPath.replaceAll("\\", "/")).toLowerCase() === DRONE_SOURCE_LOCK_FILENAME)
			throw new NshHostError("INVALID_PATH", "Refused forged .drone-source.json inside remote skill bundle");
		assertSafeBundleRelativePath(relPath);
		if (!(plugin ? pluginPath(relPath) : isAllowedSkillBundlePath(relPath))) {
			skippedUnsupported.push(relPath);
			continue;
		}
		if (selected.length >= MAX_BUNDLE_FILES)
			throw new NshHostError("BUNDLE_TOO_LARGE", `Skill bundle exceeds max file count (${MAX_BUNDLE_FILES})`);
		if (typeof entry.size === "number" && entry.size > MAX_BUNDLE_FILE_BYTES)
			throw new NshHostError(
				"BUNDLE_TOO_LARGE",
				`File ${relPath} exceeds max file size (${MAX_BUNDLE_FILE_BYTES} bytes)`,
			);
		declaredTotal += typeof entry.size === "number" ? entry.size : 0;
		if (declaredTotal > MAX_BUNDLE_TOTAL_BYTES)
			throw new NshHostError(
				"BUNDLE_TOO_LARGE",
				`Skill bundle exceeds max total size (${MAX_BUNDLE_TOTAL_BYTES} bytes)`,
			);
		selected.push({ fullPath: entry.path, relPath });
	}
	assertUniqueBundlePaths(selected.map((s) => s.relPath));
	return { selected, skippedUnsupported };
}

function parseGitHubTreeJson(buf: Buffer): TreeEntry[] {
	let treePayload: { tree?: TreeEntry[]; truncated?: boolean };
	try {
		treePayload = safeJsonParse<{ tree?: TreeEntry[]; truncated?: boolean }>(buf.toString("utf8"));
	} catch {
		throw new NshHostError("INVALID_RESPONSE", "Malformed GitHub tree JSON response");
	}
	if (!Array.isArray(treePayload.tree) || treePayload.truncated === true) {
		throw new NshHostError("INVALID_RESPONSE", "Invalid or truncated GitHub tree response");
	}
	return treePayload.tree;
}

export function makeFileEntry(relativePath: string, content: Buffer): ScannableBundleFile {
	return {
		relativePath,
		content,
		sizeBytes: content.byteLength,
		sha256: sha256Hex(content),
		isText: isTextBuffer(content),
	};
}

export async function fetchRemoteSkillBundle(
	source: string,
	opts: SafeFetchOptions = {},
): Promise<FetchedSkillBundle> {
	const spec = parseGitHubSpec(source);
	if (!spec) {
		const safeUrl = assertSafeHttpsUrl(source);
		const { buffer, url } = await fetchSafeHttpsBuffer(safeUrl.href, {
			...opts,
			maxBytes: MAX_BUNDLE_FILE_BYTES,
		});
		return {
			sourceUrl: url,
			subdirPath: ".",
			files: [makeFileEntry("SKILL.md", buffer)],
			skippedUnsupported: [],
		};
	}
	const commitSha = await resolveCommitSha(spec, opts);
	const pinnedRef = commitSha ?? spec.ref;
	const encodedRef = pinnedRef.split("/").map(encodeURIComponent).join("/");
	const treeUrl = `https://api.github.com/repos/${spec.owner}/${spec.repo}/git/trees/${encodedRef}?recursive=1`;
	const { buffer: treeBuf } = await fetchSafeHttpsBuffer(treeUrl, {
		...opts,
		maxBytes: MAX_REMOTE_API_BYTES,
		accept: "application/vnd.github+json",
	});
	const tree = parseGitHubTreeJson(treeBuf);
	const subdir = spec.subdirCandidates.find((c) =>
		tree.some((entry) => entry.type === "blob" && entry.path && pluginMarker(entry.path, c)),
	);
	if (subdir === undefined) throw new NshHostError("NOT_FOUND", "Skill directory not found");
	const { selected, skippedUnsupported } = selectTreeEntries(tree, subdir);
	const files: ScannableBundleFile[] = [];
	let actualTotal = 0;
	for (const item of selected) {
		const encodedPath = item.fullPath.split("/").map(encodeURIComponent).join("/");
		const rawUrl = `https://raw.githubusercontent.com/${spec.owner}/${spec.repo}/${encodedRef}/${encodedPath}`;
		const limit = Math.min(MAX_BUNDLE_FILE_BYTES, MAX_BUNDLE_TOTAL_BYTES - actualTotal);
		const { buffer } = await fetchSafeHttpsBuffer(rawUrl, { ...opts, maxBytes: limit });
		actualTotal += buffer.byteLength;
		if (actualTotal > MAX_BUNDLE_TOTAL_BYTES)
			throw new NshHostError(
				"BUNDLE_TOO_LARGE",
				`Skill bundle exceeds max total size (${MAX_BUNDLE_TOTAL_BYTES} bytes)`,
			);
		files.push(makeFileEntry(item.relPath, buffer));
	}
	const encodedSubdir = subdir ? subdir.split("/").map(encodeURIComponent).join("/") : "";
	const skillUrlPath = encodedSubdir ? `${encodedSubdir}/SKILL.md` : "SKILL.md";
	return {
		sourceUrl: `https://raw.githubusercontent.com/${spec.owner}/${spec.repo}/${encodedRef}/${skillUrlPath}`,
		sourceRepo: `${spec.owner}/${spec.repo}`,
		subdirPath: subdir,
		ref: spec.ref,
		commitSha,
		files,
		skippedUnsupported,
	};
}
