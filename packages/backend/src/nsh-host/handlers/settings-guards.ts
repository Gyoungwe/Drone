import { lstat } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { NshHostError } from "../types";

const POSIX_PROTECTED_PREFIXES = [
	"/etc",
	"/private/etc",
	"/System",
	"/usr",
	"/bin",
	"/sbin",
	"/lib",
	"/lib64",
	"/boot",
	"/dev",
	"/proc",
	"/sys",
	"/root",
	"/private/var/db",
	"/private/var/root",
];

const POSIX_PROTECTED_EXACT = new Set(["/var", "/private/var", "/Library", "/private"]);
const DARWIN_OS_ROOT_SYMLINKS = new Set(["/var", "/tmp", "/etc"]);

const SENSITIVE_HOME_SUBDIRS = [
	".ssh",
	".gnupg",
	".aws",
	".kube",
	".docker",
	".azure",
	join(".config", "gcloud"),
];

const WIN_PROTECTED_PREFIXES = [
	"c:\\windows",
	"c:\\program files",
	"c:\\program files (x86)",
	"c:\\programdata",
];

const BLOCKED_METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog", "instance-data"]);
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const BLOCKED_ENV_EXACT = new Set([
	"PATH",
	"PATHEXT",
	"COMSPEC",
	"SYSTEMROOT",
	"WINDIR",
	"HOME",
	"USERPROFILE",
	"NODE_OPTIONS",
	"NODE_EXTRA_CA_CERTS",
	"NODE_PATH",
	"NODE_TLS_REJECT_UNAUTHORIZED",
	"ELECTRON_RUN_AS_NODE",
	"BASH_ENV",
	"ENV",
	"IFS",
	"ZDOTDIR",
	"SHELL",
	"SHELLOPTS",
	"PS4",
	"CDPATH",
	"FPATH",
	"PERL5OPT",
	"PERL5LIB",
	"RUBYOPT",
	"RUBYLIB",
	"JAVA_TOOL_OPTIONS",
	"_JAVA_OPTIONS",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"REQUESTS_CA_BUNDLE",
	"CURL_CA_BUNDLE",
]);
const BLOCKED_ENV_PREFIXES = [
	"LD_",
	"DYLD_",
	"PYTHON",
	"UV_",
	"PIP_",
	"NPM_CONFIG_",
	"YARN_",
	"PNPM_",
	"GIT_",
];

export function isPrototypeKey(key: string): boolean {
	return PROTOTYPE_KEYS.has(key) || Object.hasOwn(Object.prototype, key);
}

/** Case-insensitive blocklist for env var keys that can hijack execution, TLS, proxies, or prototypes. */
export function isBlockedEnvKey(key: string): boolean {
	if (isPrototypeKey(key) || PROTOTYPE_KEYS.has(key.toLowerCase())) return true;
	const upper = key.toUpperCase();
	return (
		BLOCKED_ENV_EXACT.has(upper) ||
		upper.endsWith("_PROXY") ||
		BLOCKED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
	);
}

function foldPath(p: string): string {
	return process.platform === "darwin" || process.platform === "win32" ? p.normalize("NFC").toLowerCase() : p;
}

export function isWithinDirectory(candidate: string, root: string): boolean {
	const c = foldPath(candidate);
	const r = foldPath(root);
	if (c === r) return true;
	const prefix = r.endsWith(sep) ? r : `${r}${sep}`;
	return c.startsWith(prefix);
}

function windowsProtectedPrefixes(): string[] {
	const extra = [
		process.env.SystemRoot,
		process.env.WINDIR,
		process.env.ProgramFiles,
		process.env["ProgramFiles(x86)"],
		process.env.ProgramData,
	]
		.filter((v): v is string => Boolean(v?.trim()))
		.map((v) => foldPath(resolve(v)));
	return [...new Set([...WIN_PROTECTED_PREFIXES, ...extra])];
}

/** Reject filesystem roots, OS system directories, and sensitive user credential directories. */
export function assertNotProtectedDir(canonicalPath: string): void {
	const normalized = resolve(canonicalPath);
	if (dirname(normalized) === normalized) {
		throw new NshHostError("INVALID_PATH", "Filesystem root directory is not allowed");
	}
	const folded = foldPath(normalized);
	if (process.platform === "win32") {
		for (const prefix of windowsProtectedPrefixes()) {
			if (folded === prefix || folded.startsWith(`${prefix}\\`)) {
				throw new NshHostError("INVALID_PATH", "Protected system directory is not allowed");
			}
		}
	} else {
		for (const exact of POSIX_PROTECTED_EXACT) {
			if (folded === foldPath(exact)) {
				throw new NshHostError("INVALID_PATH", "Protected system directory is not allowed");
			}
		}
		for (const prefix of POSIX_PROTECTED_PREFIXES) {
			if (isWithinDirectory(normalized, prefix)) {
				throw new NshHostError("INVALID_PATH", "Protected system directory is not allowed");
			}
		}
	}
	const home = homedir();
	if (home) {
		for (const sub of SENSITIVE_HOME_SUBDIRS) {
			if (isWithinDirectory(normalized, join(home, sub))) {
				throw new NshHostError("INVALID_PATH", "Sensitive user credential directory is not allowed");
			}
		}
	}
}

export function isProtectedPath(canonicalPath: string): boolean {
	try {
		assertNotProtectedDir(canonicalPath);
		return false;
	} catch {
		return true;
	}
}

/** Reject symlinks at the leaf or any intermediate ancestor (ignoring macOS OS root links /var, /tmp, /etc). */
export async function assertNoSymlinkAncestors(rawPath: string): Promise<void> {
	let cur = resolve(rawPath);
	for (;;) {
		const parent = dirname(cur);
		if (parent === cur) break;
		if (!(process.platform === "darwin" && DARWIN_OS_ROOT_SYMLINKS.has(cur))) {
			const info = await lstat(cur).catch(() => null);
			if (info?.isSymbolicLink()) {
				throw new NshHostError("INVALID_PATH", "Symlink in path is not allowed");
			}
		}
		cur = parent;
	}
}

/** Redact tokens, passwords, Bearer/Basic headers, JWTs, JSON secret fields, and URL credentials. */
export function sanitizeSecretText(
	raw: string | undefined,
	fallback: string,
	extraSecrets?: readonly string[],
): string {
	let cleaned = (raw ?? "")
		.replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]")
		.replaceAll(/\bBasic\s+[A-Za-z0-9+/=]+/giu, "Basic [REDACTED]")
		.replaceAll(
			/(?<![A-Za-z0-9])(sk-[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]{10,}|AIza[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16}|gh[opsu]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[bpas]-[A-Za-z0-9-]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/gu,
			"[REDACTED]",
		)
		.replaceAll(
			/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|passwd|authorization)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;})&"']+)/giu,
			"$1[REDACTED]",
		)
		.replaceAll(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/giu, "$1[REDACTED]@");
	for (const secret of extraSecrets ?? []) {
		if (secret && secret.length >= 4) cleaned = cleaned.replaceAll(secret, "[REDACTED]");
	}
	cleaned = cleaned.trim();
	return cleaned ? cleaned.slice(0, 240) : fallback;
}

function parseIpv4IntPart(part: string): number | null {
	if (/^0x[0-9a-f]+$/i.test(part)) return Number.parseInt(part.slice(2), 16);
	if (/^0[0-7]+$/.test(part)) return Number.parseInt(part, 8);
	if (/^\d+$/.test(part)) return Number.parseInt(part, 10);
	return null;
}

/** Parse standard, shortened, decimal, octal, or hex IPv4 literals into 4 octets. */
function parseIpv4Loose(raw: string): [number, number, number, number] | null {
	const parts = raw.split(".");
	if (parts.length < 1 || parts.length > 4) return null;
	const nums: number[] = [];
	for (const p of parts) {
		const n = parseIpv4IntPart(p);
		if (n === null || !Number.isFinite(n) || n < 0) return null;
		nums.push(n);
	}
	const last = nums.at(-1) ?? 0;
	const maxLast = 256 ** (5 - nums.length) - 1;
	if (last > maxLast) return null;
	for (let i = 0; i < nums.length - 1; i += 1) {
		if ((nums[i] ?? 0) > 255) return null;
	}
	let val = last;
	for (let i = 0; i < nums.length - 1; i += 1) {
		val += (nums[i] ?? 0) * 256 ** (3 - i);
	}
	return [(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff];
}

function isPrivateOrReservedIpv4Octets([a, b, c]: [number, number, number, number]): boolean {
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 0 && (c === 0 || c === 2)) ||
		(a === 192 && b === 168) ||
		(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
		(a === 203 && b === 0 && c === 113) ||
		a >= 224
	);
}

function isMetadataOrReservedIpv4Octets([a, b, c, d]: [number, number, number, number]): boolean {
	return (
		a === 0 || (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200) || a >= 224
	);
}

/** Expand any valid IPv6 literal (compressed, uncompressed, IPv4-embedded, or zoned) to 8 16-bit groups. */
function expandIpv6(raw: string): number[] | null {
	const stripped = raw.split("%")[0] ?? "";
	if (isIP(stripped) !== 6) return null;
	const halves = stripped.split("::");
	if (halves.length > 2) return null;
	const parseSide = (side: string): number[] | null => {
		if (!side) return [];
		const out: number[] = [];
		for (const token of side.split(":")) {
			if (token.includes(".")) {
				const v4 = parseIpv4Loose(token);
				if (!v4) return null;
				out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
			} else {
				const val = Number.parseInt(token, 16);
				if (Number.isNaN(val) || val < 0 || val > 0xffff) return null;
				out.push(val);
			}
		}
		return out;
	};
	const left = parseSide(halves[0] ?? "");
	const right = halves.length === 2 ? parseSide(halves[1] ?? "") : [];
	if (!left || !right) return null;
	const missing = 8 - left.length - right.length;
	if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
	return [...left, ...Array<number>(missing).fill(0), ...right];
}

function embeddedIpv4FromIpv6(g: readonly number[]): [number, number, number, number] | null {
	const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
	const tail = (): [number, number, number, number] => [
		(g6 >> 8) & 0xff,
		g6 & 0xff,
		(g7 >> 8) & 0xff,
		g7 & 0xff,
	];
	// ::ffff:0:0/96 (IPv4-mapped), ::ffff:0:0:0/96 (IPv4-translated), ::/96 (IPv4-compatible), 64:ff9b::/96 (NAT64)
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return tail();
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return tail();
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && (g6 !== 0 || g7 > 1)) {
		return tail();
	}
	if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return tail();
	// 2002::/16 (6to4)
	if (g0 === 0x2002) return [(g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff];
	return null;
}

function normalizeHost(rawHostname: string): string {
	const host = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
	return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** True when hostname is an IPv4 or IPv6 literal rather than a DNS domain name. */
export function isIpLiteralHost(rawHostname: string): boolean {
	const bare = normalizeHost(rawHostname);
	return Boolean(bare && (parseIpv4Loose(bare) || expandIpv6(bare)));
}

/** True only for RFC 2544 198.18.0.0/15 or strict IPv4-mapped ::ffff:198.18.0.0/15 (Clash/Surge TUN Fake-IP). */
export function isProxyFakeIpAddress(rawAddr: string): boolean {
	const bare = normalizeHost(rawAddr);
	const v4 = parseIpv4Loose(bare);
	if (v4) return v4[0] === 198 && (v4[1] === 18 || v4[1] === 19);
	const v6 = expandIpv6(bare);
	if (!v6) return false;
	const [g0, g1, g2, g3, g4, g5, g6 = 0] = v6;
	if (g0 !== 0 || g1 !== 0 || g2 !== 0 || g3 !== 0 || g4 !== 0 || g5 !== 0xffff) return false;
	const a = (g6 >> 8) & 0xff;
	const b = g6 & 0xff;
	return a === 198 && (b === 18 || b === 19);
}

/** Reject loopback, link-local, metadata, RFC1918, CGNAT, ULA, and local-domain targets for remote MCP HTTPS URLs. */
export function isBlockedMcpHost(rawHostname: string): boolean {
	const bare = normalizeHost(rawHostname);
	if (!bare) return true;
	if (
		bare === "localhost" ||
		bare.endsWith(".localhost") ||
		bare.endsWith(".local") ||
		bare.endsWith(".internal") ||
		BLOCKED_METADATA_HOSTS.has(bare)
	) {
		return true;
	}
	const v4 = parseIpv4Loose(bare);
	if (v4) return isPrivateOrReservedIpv4Octets(v4);
	const v6 = expandIpv6(bare);
	if (v6) {
		const isAllZero = v6.every((n) => n === 0);
		const isLoopback = v6.slice(0, 7).every((n) => n === 0) && v6[7] === 1;
		if (isAllZero || isLoopback) return true;
		const g0 = v6[0] ?? 0;
		if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
		if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
		if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
		if (g0 === 0x0064 && v6[1] === 0xff9b && v6[2] === 1) return true; // 64:ff9b:1::/48 local NAT64
		const embedded = embeddedIpv4FromIpv6(v6);
		if (embedded) return isPrivateOrReservedIpv4Octets(embedded);
		return false;
	}
	return false;
}

/** Reject cloud metadata, link-local, unspecified, and multicast targets for WebDAV while permitting private LANs. */
export function isBlockedWebdavHost(rawHostname: string): boolean {
	const bare = normalizeHost(rawHostname);
	if (!bare) return true;
	if (BLOCKED_METADATA_HOSTS.has(bare)) return true;
	const v4 = parseIpv4Loose(bare);
	if (v4) return isMetadataOrReservedIpv4Octets(v4);
	const v6 = expandIpv6(bare);
	if (v6) {
		if (v6.every((n) => n === 0)) return true; // :: unspecified
		const g0 = v6[0] ?? 0;
		if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
		if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
		// AWS IMDSv2 IPv6 fd00:ec2::254
		if (g0 === 0xfd00 && v6[1] === 0x0ec2 && v6.slice(2, 7).every((n) => n === 0) && v6[7] === 0x0254) {
			return true;
		}
		const embedded = embeddedIpv4FromIpv6(v6);
		if (embedded) return isMetadataOrReservedIpv4Octets(embedded);
		return false;
	}
	return false;
}
