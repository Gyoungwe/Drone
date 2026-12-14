import type { ProviderInfo } from "@drone/shared";
import { extractEmailFromIdToken } from "../session-engine/antigravity-account";
import {
	ANTIGRAVITY_PROVIDER_ID,
	LEGACY_ANTIGRAVITY_PROVIDER_ID,
} from "../session-engine/antigravity-cli-login";
import type { ModelRuntime } from "../session-engine/sdk";
import { readJsonFile } from "./jsonc";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

export interface AntigravityAuthCompatResult {
	readonly configured: boolean;
	readonly source?: ProviderInfo["authSource"];
	readonly account?: string | null;
	readonly keyName?: typeof ANTIGRAVITY_PROVIDER_ID | typeof LEGACY_ANTIGRAVITY_PROVIDER_ID;
}

function extractCredentialAccount(entry: Record<string, unknown>): string | null {
	for (const field of ["email", "account", "accountEmail"] as const) {
		const raw = entry[field];
		if (typeof raw === "string" && EMAIL_RE.test(raw.trim())) return raw.trim();
	}
	return extractEmailFromIdToken(entry.id_token ?? entry.idToken);
}

function parseCredentialEntry(
	raw: unknown,
): { source: ProviderInfo["authSource"]; account: string | null } | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (rec.type === "oauth") {
		const hasAccess = typeof rec.access === "string" && rec.access.trim().length > 0;
		const hasRefresh = typeof rec.refresh === "string" && rec.refresh.trim().length > 0;
		if (!hasAccess && !hasRefresh) return null;
		return { source: "oauth", account: extractCredentialAccount(rec) };
	}
	if (rec.type === "api_key") {
		if (typeof rec.key !== "string" || !rec.key.trim()) return null;
		return { source: "api_key", account: extractCredentialAccount(rec) };
	}
	return null;
}

/**
 * Read-only compatibility lookup for native Pi `auth.json` entries:
 * checks canonical `antigravity` first, then falls back to native Pi `google-antigravity`
 * without mutating the user's `auth.json`.
 */
export async function readAntigravityAuthCompat(authPath: string): Promise<AntigravityAuthCompatResult> {
	const data = await readJsonFile(authPath);
	for (const keyName of [ANTIGRAVITY_PROVIDER_ID, LEGACY_ANTIGRAVITY_PROVIDER_ID] as const) {
		const parsed = parseCredentialEntry(data[keyName]);
		if (parsed) {
			return {
				configured: true,
				source: parsed.source,
				account: parsed.account,
				keyName,
			};
		}
	}
	return { configured: false };
}

const DEFAULT_ANTIGRAVITY_CATALOG = [
	{
		id: "gemini-2.5-pro",
		name: "Gemini 2.5 Pro",
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		reasoning: true,
		imageInput: true,
	},
	{
		id: "claude-sonnet-4",
		name: "Claude Sonnet 4",
		contextWindow: 200_000,
		maxTokens: 64_000,
		reasoning: true,
		imageInput: true,
	},
] as const;

/** Default multimodal recommended catalog when Antigravity is authorized but local CLI catalog is empty. */
export function antigravityFallbackModelInfos(): ProviderInfo["models"] {
	return DEFAULT_ANTIGRAVITY_CATALOG.map((m) => ({
		id: m.id,
		name: m.name,
		reasoning: m.reasoning,
		imageInput: m.imageInput,
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
		costInput: 0,
		costOutput: 0,
		lastUsedAt: null,
	}));
}

type RuntimeModel = ReturnType<ModelRuntime["getModels"]>[number];

export function resolveAntigravityAuthView(
	rawStatus: { configured: boolean; source?: ProviderInfo["authSource"]; label?: string },
	agyCompat: AntigravityAuthCompatResult,
	agyAccount: string | null,
): { configured: boolean; authSource?: ProviderInfo["authSource"]; authLabel?: string } {
	const configured = rawStatus.configured || agyCompat.configured;
	const authSource = rawStatus.configured ? rawStatus.source : agyCompat.source;
	const authLabel =
		configured && agyAccount
			? `OAuth · ${agyAccount}`
			: rawStatus.configured
				? rawStatus.label
				: configured
					? authSource === "api_key"
						? "API Key"
						: "OAuth"
					: rawStatus.label;
	return { configured, authSource, authLabel };
}

/** Minimal runtime model descriptors so `testProvider("antigravity")` can probe even without local CLI models. */
export function antigravityFallbackRuntimeModels(): RuntimeModel[] {
	return DEFAULT_ANTIGRAVITY_CATALOG.map(
		(m) =>
			({
				id: m.id,
				name: m.name,
				provider: ANTIGRAVITY_PROVIDER_ID,
				api: "agy-stream",
				baseUrl: "https://antigravity.google",
				input: ["text", "image"],
				reasoning: m.reasoning,
				contextWindow: m.contextWindow,
				maxTokens: m.maxTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}) as RuntimeModel,
	);
}
