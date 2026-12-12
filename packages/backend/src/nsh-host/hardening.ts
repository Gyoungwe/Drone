import { fileURLToPath } from "node:url";
import { NshHostError } from "./types";

const SECRET_PATTERNS: readonly RegExp[] = [
	/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
	/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g,
	/\bAIza[0-9A-Za-z_-]{20,}\b/g,
	/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
	/\b(?:[a-z0-9_-]*?(?:api[_-]?key|token|secret|password)|authorization)["']?\s*[:=]\s*["']?[^\s"',;}{]+["']?/gi,
];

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
	delete env.NODE_OPTIONS;
	delete env.NODE_DEBUG;
	const preload = new URL("../../../../node_modules/jiti/lib/jiti-register.mjs", import.meta.url);
	// The existing POSIX launcher passes an absolute path. Drive letters are URL schemes in --import.
	const validPreload =
		flags[2] === preload.href || (process.platform !== "win32" && flags[2] === fileURLToPath(preload));
	if (
		nodeOptions ||
		flags.length !== 3 ||
		flags[0] !== "--disable-sigusr1" ||
		flags[1] !== "--import" ||
		!validPreload ||
		entry !== fileURLToPath(new URL("./cli.ts", import.meta.url))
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
