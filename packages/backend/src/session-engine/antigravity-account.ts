import { join } from "node:path";
import { droneAntigravityDirs } from "./antigravity-cli-login";
import { readSmallJson } from "./antigravity-exec";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const MAX_EMAIL_LEN = 254;

export interface AntigravityAccountResolveOptions {
	agentDir: string;
	homeDir: string;
	hasProfileToken: boolean;
	hasDroneLogin: boolean;
	source: "agy-cli" | "managed-acp" | "none";
}

function normalizeEmail(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > MAX_EMAIL_LEN || !EMAIL_RE.test(trimmed)) return null;
	return trimmed;
}

/** Decode only the `email` claim from an OIDC JWT `id_token` in memory; never returns or logs tokens. */
export function extractEmailFromIdToken(idToken: unknown): string | null {
	if (typeof idToken !== "string") return null;
	const parts = idToken.split(".");
	if (parts.length < 2 || !parts[1]) return null;
	try {
		const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
		const payload: unknown = JSON.parse(decoded);
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
		return normalizeEmail((payload as Record<string, unknown>).email);
	} catch {
		return null;
	}
}

function readActiveAccountEmail(filePath: string): string | null {
	return normalizeEmail(readSmallJson(filePath)?.active);
}

function readIdTokenEmail(filePath: string): string | null {
	return extractEmailFromIdToken(readSmallJson(filePath)?.id_token);
}

function resolveProfileAccountEmail(agentDir: string): string | null {
	const base = join(agentDir, "antigravity-acp-provider", "gemini");
	return (
		readActiveAccountEmail(join(base, "google_accounts.json")) ??
		readIdTokenEmail(join(base, "antigravity-acp", "acp_token.json"))
	);
}

function resolveDroneLoginAccountEmail(
	agentDir: string,
	homeDir: string,
	source: AntigravityAccountResolveOptions["source"],
): string | null {
	const { root, geminiDir, appDataDir } = droneAntigravityDirs(agentDir);
	const found =
		readActiveAccountEmail(join(geminiDir, "google_accounts.json")) ??
		readIdTokenEmail(join(geminiDir, "oauth_creds.json")) ??
		readIdTokenEmail(join(appDataDir, "acp_token.json")) ??
		readIdTokenEmail(join(root, "app-data", "acp_token.json"));
	if (found) return found;
	if (source === "agy-cli") {
		return readActiveAccountEmail(join(homeDir, ".gemini", "google_accounts.json"));
	}
	return null;
}

/**
 * Pure local, zero-network, zero-Keychain lookup of the signed-in Google Antigravity email.
 * Returns `null` safely if no non-sensitive account metadata or valid `id_token` email exists.
 */
export function resolveAntigravityAccountEmail(opts: AntigravityAccountResolveOptions): string | null {
	if (opts.hasProfileToken && !opts.hasDroneLogin) {
		return resolveProfileAccountEmail(opts.agentDir);
	}
	if (opts.hasDroneLogin && !opts.hasProfileToken) {
		return resolveDroneLoginAccountEmail(opts.agentDir, opts.homeDir, opts.source);
	}
	if (opts.hasDroneLogin && opts.hasProfileToken) {
		return opts.source === "managed-acp"
			? (resolveProfileAccountEmail(opts.agentDir) ??
					resolveDroneLoginAccountEmail(opts.agentDir, opts.homeDir, opts.source))
			: (resolveDroneLoginAccountEmail(opts.agentDir, opts.homeDir, opts.source) ??
					resolveProfileAccountEmail(opts.agentDir));
	}
	return null;
}
