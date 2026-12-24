import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { hasControlChar, REDACTED, redactSecrets } from "@gyoungwe/drone-contracts";
import { foldPath } from "@gyoungwe/drone-contracts/permissions";
import { NshHostError } from "../types";
import { isLoopbackHttpUrl } from "./settings-guards-ip";

export * from "./settings-guards-ip";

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

/** Validate an OAuth authorization URL (https or canonical loopback http, no credentials or control chars). */
export function validateAuthorizationUrl(rawUrl: string): string {
	if (!rawUrl || rawUrl.length > 16_384 || hasControlChar(rawUrl, { includeLineSeparators: true })) {
		throw new NshHostError("INVALID_ARGS", "Invalid authorization URL");
	}
	if (!URL.canParse(rawUrl)) throw new NshHostError("INVALID_ARGS", "Invalid authorization URL");
	const url = new URL(rawUrl);
	if (url.username || url.password) throw new NshHostError("INVALID_ARGS", "Invalid authorization URL");
	const local = url.protocol === "http:" && isLoopbackHttpUrl(rawUrl, url);
	if (!local && url.protocol !== "https:") {
		throw new NshHostError("INVALID_ARGS", "Invalid authorization URL");
	}
	return url.toString();
}

/** Redact tokens, passwords, Bearer/Basic headers, JWTs, JSON secret fields, and URL credentials. */
export function sanitizeSecretText(
	raw: string | undefined,
	fallback: string,
	extraSecrets?: readonly string[],
): string {
	let cleaned = redactSecrets(raw ?? "", undefined, REDACTED, { highEntropy: false });
	for (const secret of extraSecrets ?? []) {
		if (secret && secret.length >= 4) cleaned = cleaned.replaceAll(secret, REDACTED);
	}
	cleaned = cleaned.trim();
	return cleaned ? cleaned.slice(0, 240) : fallback;
}
