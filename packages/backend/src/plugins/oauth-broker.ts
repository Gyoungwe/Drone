import { createHash, randomBytes } from "node:crypto";
import type { AccountSummaryDto } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { AccountStore } from "../extensions/account-store";
import { sanitizeSecretText } from "../nsh-host/handlers/settings-guards";
import { NshHostError } from "../nsh-host/types";
import type { GrantService } from "./grant-service";
import { canonicalizeProviderId, getTrustedProvider, type OAuthEndpointPolicy } from "./provider-registry";

export interface PkcePair {
	readonly codeVerifier: string;
	readonly codeChallenge: string;
	readonly codeChallengeMethod: "S256";
}

export interface OAuthAuthorizationStart {
	readonly provider: string;
	readonly authorizationUrl: string;
	readonly state: string;
	readonly redirectUri: string;
	readonly expiresAt: string;
}

interface PendingOAuthSession {
	readonly provider: string;
	readonly clientId: string;
	readonly codeVerifier: string;
	readonly redirectUri: string;
	readonly issuer: string;
	readonly resource: string;
	readonly scopes: readonly string[];
	readonly label?: string;
	readonly expiresAtMs: number;
}

export interface OAuthBrokerOptions {
	readonly accountStore: AccountStore;
	readonly grantService?: GrantService;
	readonly fetchImpl?: typeof fetch;
	readonly sessionTtlMs?: number;
}

const DEFAULT_SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_OAUTH_SESSIONS = 64;
const LOOPBACK_CALLBACK_RE = /^http:\/\/127\.0\.0\.1:(\d{2,5})\/oauth\/callback(?:\/[0-9a-f]{16,64})?$/u;

export function generatePkcePair(): PkcePair {
	const codeVerifier = randomBytes(32).toString("base64url");
	const codeChallenge = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
	return { codeVerifier, codeChallenge, codeChallengeMethod: "S256" };
}

export function validateLoopbackRedirectUri(redirectUri: string): string {
	const trimmed = redirectUri.trim();
	const match = LOOPBACK_CALLBACK_RE.exec(trimmed);
	if (!match) {
		throw new NshHostError(
			"INVALID_REDIRECT",
			"RFC 8252 OAuth redirect URI must use an explicit http://127.0.0.1:<port>/oauth/callback loopback URI",
		);
	}
	const port = Number(match[1]);
	if (!Number.isInteger(port) || port < 1024 || port > 65535) {
		throw new NshHostError(
			"INVALID_REDIRECT",
			"OAuth loopback port must be an unprivileged port (1024-65535)",
		);
	}
	return trimmed;
}

function requireOAuthPolicy(provider: string): {
	readonly canonical: string;
	readonly issuer: string;
	readonly audience: string;
	readonly oauth: OAuthEndpointPolicy;
} {
	const canonical = canonicalizeProviderId(provider);
	const policy = getTrustedProvider(canonical);
	if (policy?.method !== "oauth" || !policy.oauth) {
		throw new NshHostError("UNSUPPORTED_PROVIDER", `Provider "${provider}" does not support trusted OAuth`);
	}
	return { canonical, issuer: policy.issuer, audience: policy.audience, oauth: policy.oauth };
}

/**
 * RFC 8252 native-app OAuth 2.1 broker:
 * - PKCE S256 + random single-use state + strict `127.0.0.1` loopback redirect verification
 * - Exact issuer/resource binding against `provider-registry.ts`
 * - Refresh tokens remain host-only in `AccountStore` with per-account refresh deduplication
 */
export class OAuthBroker {
	private readonly accountStore: AccountStore;
	private readonly grantService?: GrantService;
	private readonly fetchImpl: typeof fetch;
	private readonly sessionTtlMs: number;
	private readonly pending = new Map<string, PendingOAuthSession>();
	private readonly inFlightRefresh = new Map<string, Promise<string>>();

	constructor(options: OAuthBrokerOptions) {
		this.accountStore = options.accountStore;
		this.grantService = options.grantService;
		this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
		this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
	}

	private prunePending(nowMs: number): void {
		for (const [key, entry] of this.pending) {
			if (entry.expiresAtMs <= nowMs) this.pending.delete(key);
		}
		while (this.pending.size >= MAX_PENDING_OAUTH_SESSIONS) {
			const oldest = this.pending.keys().next().value;
			if (oldest === undefined) break;
			this.pending.delete(oldest);
		}
	}

	startAuthorization(input: {
		readonly provider: string;
		readonly clientId: string;
		readonly redirectPort: number;
		readonly redirectUri?: string;
		readonly scopes?: readonly string[];
		readonly label?: string;
	}): OAuthAuthorizationStart {
		const { canonical, issuer, audience, oauth } = requireOAuthPolicy(input.provider);
		const clientId = input.clientId.trim();
		if (!clientId) throw new NshHostError("INVALID_ARGS", "OAuth clientId is required");
		const redirectUri = validateLoopbackRedirectUri(
			input.redirectUri ?? `http://127.0.0.1:${input.redirectPort}/oauth/callback`,
		);
		const nowMs = Date.now();
		this.prunePending(nowMs);
		const pkce = generatePkcePair();
		const state = randomBytes(24).toString("base64url");
		const scopes = input.scopes?.length ? [...new Set(input.scopes)] : [...oauth.defaultScopes];
		const expiresAtMs = nowMs + this.sessionTtlMs;
		this.pending.set(state, {
			provider: canonical,
			clientId,
			codeVerifier: pkce.codeVerifier,
			redirectUri,
			issuer,
			resource: audience,
			scopes,
			...(input.label ? { label: input.label } : {}),
			expiresAtMs,
		});
		const url = new URL(oauth.authorizationEndpoint);
		url.searchParams.set("response_type", "code");
		url.searchParams.set("client_id", clientId);
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set("scope", scopes.join(" "));
		url.searchParams.set("state", state);
		url.searchParams.set("code_challenge", pkce.codeChallenge);
		url.searchParams.set("code_challenge_method", pkce.codeChallengeMethod);
		url.searchParams.set("resource", audience);
		return {
			provider: canonical,
			authorizationUrl: url.toString(),
			state,
			redirectUri,
			expiresAt: new Date(expiresAtMs).toISOString(),
		};
	}

	async handleLoopbackCallback(input: {
		readonly state: string;
		readonly code: string;
		readonly redirectUri: string;
		readonly issuer?: string;
	}): Promise<AccountSummaryDto> {
		const session = this.pending.get(input.state);
		this.pending.delete(input.state);
		if (!session) throw new NshHostError("INVALID_STATE", "OAuth state is unknown or already consumed");
		if (Date.now() > session.expiresAtMs)
			throw new NshHostError("EXPIRED_STATE", "OAuth authorization session expired");
		const code = typeof input.code === "string" ? input.code.trim() : "";
		if (!code) throw new NshHostError("INVALID_ARGS", "OAuth authorization code is required");
		if (input.redirectUri !== session.redirectUri) {
			throw new NshHostError("INVALID_REDIRECT", "OAuth callback redirect URI mismatch");
		}
		if (input.issuer && input.issuer !== session.issuer) {
			throw new NshHostError("ISSUER_MISMATCH", `OAuth callback issuer mismatch: expected ${session.issuer}`);
		}
		const { oauth } = requireOAuthPolicy(session.provider);
		const body = new URLSearchParams({
			grant_type: "authorization_code",
			code,
			client_id: session.clientId,
			redirect_uri: session.redirectUri,
			code_verifier: session.codeVerifier,
			resource: session.resource,
		});
		const resp = await this.fetchImpl(oauth.tokenEndpoint, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
			body: body.toString(),
		});
		if (!resp.ok)
			throw new NshHostError("OAUTH_EXCHANGE_FAILED", `OAuth token exchange failed (${resp.status})`);
		const payload = (await resp.json()) as Record<string, unknown>;
		const accessToken = typeof payload.access_token === "string" ? payload.access_token.trim() : "";
		if (!accessToken) throw new NshHostError("OAUTH_EXCHANGE_FAILED", "OAuth response missing access_token");
		const refreshToken = typeof payload.refresh_token === "string" ? payload.refresh_token.trim() : undefined;
		const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : undefined;
		const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined;
		const saved = await this.accountStore.saveAccount({
			provider: session.provider,
			label: session.label ?? session.provider,
			method: "oauth",
			issuer: session.issuer,
			...(typeof payload.sub === "string" ? { subject: payload.sub } : {}),
			...(typeof payload.tenant === "string" ? { tenant: payload.tenant } : {}),
			metadata: { clientId: session.clientId, resource: session.resource },
			secret: {
				accessToken,
				...(refreshToken ? { refreshToken } : {}),
				...(expiresAt ? { expiresAt } : {}),
				tokenType: typeof payload.token_type === "string" ? payload.token_type : "Bearer",
				scope: typeof payload.scope === "string" ? payload.scope : session.scopes.join(" "),
			},
		});
		return saved.account;
	}

	/** Deduplicated host-side OAuth access token refresh; marks associated grants expired on failure. */
	async refreshAccessToken(accountId: string): Promise<string> {
		const existing = this.inFlightRefresh.get(accountId);
		if (existing) return existing;
		const promise = this.performRefresh(accountId).finally(() => {
			this.inFlightRefresh.delete(accountId);
		});
		this.inFlightRefresh.set(accountId, promise);
		return promise;
	}

	private async performRefresh(accountId: string): Promise<string> {
		const resolved = await this.accountStore.resolveSecret(accountId);
		if (resolved?.method !== "oauth") {
			throw new NshHostError("NOT_FOUND", `OAuth account not found: ${accountId}`);
		}
		const refreshToken = resolved.secret.refreshToken;
		if (!refreshToken) {
			await this.grantService?.revokeGrants({ accountId, markExpired: true });
			throw new NshHostError("REFRESH_UNAVAILABLE", "Account has no refresh token; reconnect required");
		}
		const { oauth, audience } = requireOAuthPolicy(resolved.provider);
		const body = new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			...(resolved.metadata?.clientId ? { client_id: resolved.metadata.clientId } : {}),
			resource: audience,
		});
		const resp = await this.fetchImpl(oauth.tokenEndpoint, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
			body: body.toString(),
		});
		if (!resp.ok) {
			await this.grantService?.revokeGrants({ accountId, markExpired: true });
			throw new NshHostError("OAUTH_REFRESH_FAILED", `OAuth refresh failed (${resp.status})`);
		}
		const payload = (await resp.json()) as Record<string, unknown>;
		const accessToken = typeof payload.access_token === "string" ? payload.access_token.trim() : "";
		if (!accessToken) {
			await this.grantService?.revokeGrants({ accountId, markExpired: true });
			throw new NshHostError("OAUTH_REFRESH_FAILED", "OAuth refresh response missing access_token");
		}
		const nextRefresh =
			typeof payload.refresh_token === "string" ? payload.refresh_token.trim() : refreshToken;
		const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : undefined;
		await this.accountStore.updateOAuthTokens(accountId, {
			accessToken,
			refreshToken: nextRefresh,
			...(expiresIn ? { expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() } : {}),
		});
		return accessToken;
	}

	async revokeRemoteToken(
		provider: string,
		token: string,
	): Promise<{ readonly status: "revoked" | "not_applicable" | "failed"; readonly error?: string }> {
		const policy = getTrustedProvider(provider);
		const endpoint = policy?.oauth?.revocationEndpoint;
		if (!endpoint || !token) return { status: "not_applicable" };
		try {
			const resp = await this.fetchImpl(endpoint, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ token }).toString(),
			});
			return resp.ok ? { status: "revoked" } : { status: "failed", error: `HTTP ${resp.status}` };
		} catch (err) {
			return {
				status: "failed",
				error: sanitizeSecretText(err instanceof Error ? err.message : String(err), "Revocation failed", [
					token,
				]),
			};
		}
	}
}
