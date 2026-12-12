import { createHash, timingSafeEqual } from "node:crypto";
import { NshHostError } from "./types";

/** Environment variable carrying the 32-byte random pipe token from parent shell. */
export const NSH_PIPE_TOKEN_ENV = "DRONE_NSH_PIPE_TOKEN";

export function assertTokenFormat(token: string) {
	if (!/^(?:[a-f0-9]{64}|[a-z0-9+/_-]{43}=?|[!-~]{32})$/i.test(token)) {
		throw new NshHostError("MISSING_PIPE_TOKEN", "DRONE_NSH_PIPE_TOKEN requires a 32-byte random token");
	}
}

const FORBIDDEN_EXEC_FLAGS = [
	"--inspect",
	"--inspect-brk",
	"--inspect-port",
	"--inspect-wait",
	"--debug",
	"--debug-brk",
	"--debug-port",
] as const;

const SECRET_PATTERNS: readonly RegExp[] = [
	/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
	/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g,
	/\bAIza[0-9A-Za-z_-]{20,}\b/g,
	/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
	/\b(?:[a-z0-9_-]*?(?:api[_-]?key|token|secret|password)|authorization)["']?\s*[:=]\s*["']?[^\s"',;}{]+["']?/gi,
];

export interface HardeningCheckOptions {
	/** Explicit opt-in for test harnesses; production CLI must leave false. */
	readonly allowInspect?: boolean;
	readonly env?: NodeJS.ProcessEnv;
	readonly execArgv?: readonly string[];
}

function isForbiddenExecArg(arg: string): boolean {
	for (const flag of FORBIDDEN_EXEC_FLAGS) {
		if (arg === flag || arg.startsWith(`${flag}=`)) return true;
	}
	return false;
}

/**
 * Pure-Node equivalent of Electron Fuses: rejects debugger/inspector injection
 * and `NODE_OPTIONS` preload tampering before any host runtime initializes.
 */
export function assertSecureNodeRuntime(options: HardeningCheckOptions = {}): void {
	const env = options.env ?? process.env;
	const execArgv = options.execArgv ?? process.execArgv;
	const nodeOptions = env.NODE_OPTIONS?.trim();
	delete env.NODE_OPTIONS;
	delete env.NODE_DEBUG;
	if (!options.allowInspect) {
		if (nodeOptions) {
			throw new NshHostError(
				"INSECURE_RUNTIME",
				"Refusing to start NSH host with NODE_OPTIONS set in environment",
			);
		}
		for (const arg of execArgv) {
			if (isForbiddenExecArg(arg)) {
				throw new NshHostError("INSECURE_RUNTIME", `Refusing to start NSH host with inspector enabled`);
			}
		}
	}
}

/**
 * Reads the pipe authentication token from `DRONE_NSH_PIPE_TOKEN` and immediately
 * removes it from `env` so child processes and crash dumps cannot inherit it.
 */
export function consumePipeToken(env: NodeJS.ProcessEnv = process.env): string {
	const raw = env[NSH_PIPE_TOKEN_ENV];
	delete env[NSH_PIPE_TOKEN_ENV];
	const token = raw ?? "";
	assertTokenFormat(token);
	return token;
}

/**
 * Constant-time token comparison via SHA-256 digest + `crypto.timingSafeEqual`
 * so neither token bytes nor token length leak over timing side-channels.
 */
export function verifyPipeToken(expected: string, provided: unknown): boolean {
	if (typeof provided !== "string" || provided.length === 0 || expected.length === 0) {
		return false;
	}
	const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
	const providedDigest = createHash("sha256").update(provided, "utf8").digest();
	return timingSafeEqual(expectedDigest, providedDigest);
}

/**
 * Redacts known secret values (such as the active pipe token) and common API key
 * formats before returning error strings across the pipe or writing to stderr.
 */
export function sanitizeErrorMessage(error: unknown, secrets: readonly string[] = []): string {
	let text = error instanceof Error ? error.message : String(error ?? "Unknown error");
	for (const secret of secrets) {
		if (secret && secret.length >= 8) {
			text = text.split(secret).join("[REDACTED]");
		}
	}
	for (const pattern of SECRET_PATTERNS) {
		text = text.replace(pattern, "[REDACTED]");
	}
	return text.length > 2048 ? `${text.slice(0, 2045)}...` : text;
}
