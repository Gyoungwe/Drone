import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { ANTIGRAVITY_PROVIDER_ID, LEGACY_ANTIGRAVITY_PROVIDER_ID } from "./antigravity-cli-login";
import type { CredentialStore } from "./sdk";

type ProviderModelDef = NonNullable<ProviderConfig["models"]>[number];

export const ANTIGRAVITY_FALLBACK_MODELS: readonly ProviderModelDef[] = [
	{
		id: "gemini-2.5-pro",
		name: "Gemini 2.5 Pro",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	},
	{
		id: "claude-sonnet-4",
		name: "Claude Sonnet 4",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	},
];

/** Normalize `google-antigravity/<model>` references to `antigravity/<model>`. */
export function normalizeAntigravityModelRef(ref: string): string {
	const trimmed = ref.trim();
	const prefix = `${LEGACY_ANTIGRAVITY_PROVIDER_ID}/`;
	return trimmed.startsWith(prefix) ? `${ANTIGRAVITY_PROVIDER_ID}/${trimmed.slice(prefix.length)}` : trimmed;
}

/**
 * Wraps a `CredentialStore` so canonical `antigravity` falls back read-only to native Pi's
 * `google-antigravity` entry in `auth.json`. Any OAuth refresh or new login writes under
 * `antigravity`, leaving the user's original `google-antigravity` entry untouched.
 */
export function createAntigravityCompatCredentialStore(inner: CredentialStore): CredentialStore {
	return {
		async read(providerId, options) {
			const direct = await inner.read(providerId, options);
			if (direct || providerId !== ANTIGRAVITY_PROVIDER_ID) return direct;
			return inner.read(LEGACY_ANTIGRAVITY_PROVIDER_ID, options);
		},
		async list(options) {
			const entries = await inner.list(options);
			const hasCanonical = entries.some((entry) => entry.providerId === ANTIGRAVITY_PROVIDER_ID);
			if (hasCanonical) return entries;
			const legacy = entries.find((entry) => entry.providerId === LEGACY_ANTIGRAVITY_PROVIDER_ID);
			if (!legacy) return entries;
			return [...entries, { providerId: ANTIGRAVITY_PROVIDER_ID, type: legacy.type }];
		},
		async modify(providerId, fn, options) {
			if (providerId !== ANTIGRAVITY_PROVIDER_ID) return inner.modify(providerId, fn, options);
			// Read legacy outside inner.modify's lock to avoid re-entrant file lock deadlock.
			const legacy = await inner.read(LEGACY_ANTIGRAVITY_PROVIDER_ID, options);
			return inner.modify(providerId, (current) => fn(current ?? legacy), options);
		},
		delete(providerId, options) {
			return inner.delete(providerId, options);
		},
	};
}
