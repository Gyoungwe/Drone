import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { NshHostError } from "./types";

const SECRET_PATTERNS: readonly RegExp[] = [
	/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
	/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g,
	/\bAIza[0-9A-Za-z_-]{20,}\b/g,
	/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
	/\b(?:[a-z0-9_-]*?(?:api[_-]?key|token|secret|password)|authorization)["']?\s*[:=]\s*["']?[^\s"',;}{]+["']?/gi,
];

const installation = new URL("../../../../", import.meta.url);
const preload = new URL("node_modules/jiti/lib/jiti-register.mjs", installation);
const entryUrl = new URL("./cli.ts", import.meta.url);
// Capture before filtering process.env. Distribution bundles must never include .git.
const skipHashes =
	process.env.DRONE_NSH_DEV_SKIP_HASH === "1" &&
	process.env.NODE_ENV === "development" &&
	existsSync(new URL(".git", installation));

// Keep these pins in sync with the native pre-spawn manifest.
const manifest = [
	[entryUrl, "8e1aa1f9652af5071a1f18cdaad3afdd53e29cb91797b3b3226791fed069ebbc"],
	[preload, "11e95e8927697942853bc80599c990c000be9a0000156043d5fe920e1f9dabfc"],
] as const;

export function assertHostIntegrity(read: (url: URL) => Buffer = readFileSync): void {
	if (skipHashes) {
		process.stderr.write("[nsh-host] development only, skipping entry SHA-256 checks\n");
		return;
	}
	for (const [url, digest] of manifest) {
		if (createHash("sha256").update(read(url)).digest("hex") !== digest) {
			throw new NshHostError("INSECURE_RUNTIME", "Host entry SHA-256 mismatch");
		}
	}
}

const allowed = new Set([
	"HOME",
	"USER",
	"LOGNAME",
	"TMPDIR",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	"USERPROFILE",
	"SystemRoot",
	"TEMP",
	"TMP",
	"APPDATA",
	"LOCALAPPDATA",
]);

export interface HardeningCheckOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly execArgv?: readonly string[];
	readonly entry?: string;
}

// Node separates the script path from execArgv. Pin both to this installation.
export function assertSecureNodeRuntime(options: HardeningCheckOptions = {}): void {
	const env = options.env ?? process.env;
	const flags = options.execArgv ?? process.execArgv;
	const entry = options.entry ?? process.argv[1];
	const nodeOptions = env.NODE_OPTIONS?.trim();
	for (const key of Object.keys(env)) {
		if (!allowed.has(key)) delete env[key];
	}
	env.PATH =
		process.platform === "win32"
			? "C:\\Windows\\System32"
			: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin";
	// The existing POSIX launcher passes an absolute path. Drive letters are URL schemes in --import.
	const validPreload =
		flags[2] === preload.href || (process.platform !== "win32" && flags[2] === fileURLToPath(preload));
	if (
		nodeOptions ||
		flags.length !== 3 ||
		flags[0] !== "--disable-sigusr1" ||
		flags[1] !== "--import" ||
		!validPreload ||
		entry !== fileURLToPath(entryUrl)
	) {
		throw new NshHostError("INSECURE_RUNTIME", "Unexpected Node runtime or entry");
	}
}

export function sanitizeErrorMessage(error: unknown): string {
	let text = error instanceof Error ? error.message : String(error ?? "Unknown error");
	for (const pattern of SECRET_PATTERNS) {
		text = text.replace(pattern, "[REDACTED]");
	}
	return text.length > 2048 ? `${text.slice(0, 2045)}...` : text;
}
