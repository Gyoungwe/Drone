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

const SENSITIVE_HOME_SUBDIRS = [".ssh", ".gnupg", ".aws", ".kube", join(".config", "gcloud")];

const WIN_PROTECTED_PREFIXES = [
	"c:\\windows",
	"c:\\program files",
	"c:\\program files (x86)",
	"c:\\programdata",
];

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

/** Reject filesystem roots, OS system directories, and sensitive user credential directories. */
export function assertNotProtectedDir(canonicalPath: string): void {
	const normalized = resolve(canonicalPath);
	if (dirname(normalized) === normalized) {
		throw new NshHostError("INVALID_PATH", "Filesystem root directory is not allowed");
	}
	const folded = foldPath(normalized);
	if (process.platform === "win32") {
		for (const prefix of WIN_PROTECTED_PREFIXES) {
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

/** Redact tokens, passwords, Bearer/Basic headers, JWTs, JSON secret fields, and URL credentials. */
export function sanitizeSecretText(raw: string | undefined, fallback: string): string {
	const cleaned = (raw ?? "")
		.replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]")
		.replaceAll(/\bBasic\s+[A-Za-z0-9+/=]+/giu, "Basic [REDACTED]")
		.replaceAll(
			/\b(sk-[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9._-]+|AIza[A-Za-z0-9_-]{10,}|gh[opsu]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[bpas]-[A-Za-z0-9-]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/gu,
			"[REDACTED]",
		)
		.replaceAll(
			/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|passwd|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/giu,
			"$1[REDACTED]",
		)
		.replaceAll(/https?:\/\/[^/\s@]+@/giu, "https://[REDACTED]@")
		.trim();
	return cleaned ? cleaned.slice(0, 240) : fallback;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
	const parts = ip.split(".").map(Number);
	if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
	const [a = 0, b = 0] = parts;
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		a >= 224
	);
}

function ipv4FromMappedIpv6(bare: string): string | null {
	const lower = bare.toLowerCase();
	if (!lower.startsWith("::ffff:")) return null;
	const tail = lower.slice(7);
	if (isIP(tail) === 4) return tail;
	const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
	if (!hexMatch?.[1] || !hexMatch[2]) return null;
	const hi = Number.parseInt(hexMatch[1], 16);
	const lo = Number.parseInt(hexMatch[2], 16);
	return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/** Reject loopback, link-local, metadata, RFC1918, CGNAT, ULA, and local-domain targets for remote MCP HTTPS URLs. */
export function isBlockedMcpHost(rawHostname: string): boolean {
	const host = rawHostname.trim().toLowerCase().replace(/\.$/, "");
	if (!host) return true;
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
	const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	const ipVersion = isIP(bare);
	if (ipVersion === 4) return isPrivateOrReservedIpv4(bare);
	if (ipVersion === 6) {
		if (bare === "::" || bare === "::1") return true;
		const mapped = ipv4FromMappedIpv6(bare);
		if (mapped) return isPrivateOrReservedIpv4(mapped);
		const first = bare.split(":")[0] ?? "";
		if (/^f[cd][0-9a-f]{2}$/i.test(first)) return true; // fc00::/7 ULA
		if (/^fe[89ab][0-9a-f]$/i.test(first)) return true; // fe80::/10 link-local
		if (/^ff[0-9a-f]{2}$/i.test(first)) return true; // multicast
		return false;
	}
	return false;
}
