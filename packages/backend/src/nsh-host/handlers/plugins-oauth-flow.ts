import { hasControlChar } from "@gyoungwe/drone-contracts";
import type {
	AccountSummaryDto,
	AccountsConnectInput,
	AccountsConnectResult,
	PluginGrantStatus,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type { GrantService } from "../../plugins/grant-service";
import type { OAuthBroker } from "../../plugins/oauth-broker";
import {
	assertTrustedProviderPolicy,
	getTrustedProvider,
	normalizeGrantDomains,
} from "../../plugins/provider-registry";
import type { PluginSecurityRuntime } from "../../plugins/runtime-wiring";
import { type NshHostContext, NshHostError } from "../types";
import { startOAuthLoopbackServer } from "./oauth-loopback";
import { sanitizeSecretText } from "./settings-guards";

export interface PluginOAuthFlowDeps {
	readonly oauthBroker: OAuthBroker;
	readonly grantService: GrantService;
	readonly securityRuntime?: PluginSecurityRuntime;
	readonly isProtectorAvailable?: () => boolean;
	readonly getRevision: () => Promise<number>;
	readonly onChanged: (payload: {
		readonly scope: "global" | "project";
		readonly revision: number;
		readonly provider?: string;
		readonly accountId?: string;
		readonly grantId?: string;
		readonly status?: PluginGrantStatus | "failed";
		readonly error?: string;
	}) => void;
}

function resolveConfiguredOAuthClientId(
	provider: string,
	metadata?: Readonly<Record<string, string>>,
): string {
	const fromMeta = metadata?.clientId?.trim();
	const envKey = `DRONE_OAUTH_CLIENT_ID_${provider.toUpperCase().replaceAll(/[^A-Z0-9]+/gu, "_")}`;
	const clientId = fromMeta || process.env[envKey]?.trim();
	if (!clientId) {
		throw new NshHostError(
			"OAUTH_CLIENT_NOT_CONFIGURED",
			`当前尚未配置 "${provider}" 的 OAuth 应用凭据，请先在账号设置中完成 OAuth 配置或改用 API Key 连接。 / OAuth app credentials for "${provider}" are not configured yet; configure OAuth in account settings or connect with an API key.`,
		);
	}
	if (clientId.length > 256 || hasControlChar(clientId, { includeLineSeparators: true })) {
		throw new NshHostError("INVALID_ARGS", "OAuth clientId contains invalid characters");
	}
	return clientId;
}

function attachLoopbackCompletion(
	loopback: Awaited<ReturnType<typeof startOAuthLoopbackServer>>,
	deps: PluginOAuthFlowDeps,
	provider: string,
	policy: NonNullable<ReturnType<typeof getTrustedProvider>>,
	input: AccountsConnectInput,
): void {
	void loopback
		.waitForCallback()
		.then(async (callbackUrl) => {
			const parsed = new URL(callbackUrl);
			const iss = parsed.searchParams.get("iss")?.trim() || undefined;
			const account = await deps.oauthBroker.handleLoopbackCallback({
				state: parsed.searchParams.get("state") ?? "",
				code: parsed.searchParams.get("code") ?? "",
				redirectUri: loopback.redirectUri,
				...(iss ? { issuer: iss } : {}),
			});
			const grant = input.consumerId?.trim()
				? await deps.grantService.createGrant({
						accountId: account.accountId,
						provider,
						consumerKind: input.consumerKind ?? "plugin",
						consumerId: input.consumerId.trim(),
						scope: input.scope ?? (input.projectCwd ? "project" : "global"),
						projectCwd: input.projectCwd ?? null,
						domains: input.domains?.length ? input.domains : policy.allowedDomains,
						delivery: input.delivery ?? policy.defaultDelivery,
						envKeys: input.envKeys?.length ? input.envKeys : policy.allowedEnvKeys,
						revision: input.revision,
					})
				: undefined;
			await deps.securityRuntime?.warmAccount(account.accountId);
			deps.onChanged({
				scope: grant?.scope ?? "global",
				revision: await deps.getRevision(),
				provider,
				accountId: account.accountId,
				...(grant ? { grantId: grant.grantId, status: grant.status } : {}),
			});
		})
		.catch(async (err: unknown) => {
			const rawMsg = err instanceof Error ? err.message : String(err);
			const message = sanitizeSecretText(rawMsg, "OAuth authorization failed");
			const revision = await deps.getRevision().catch(() => 0);
			deps.onChanged({
				scope: input.scope ?? (input.projectCwd ? "project" : "global"),
				revision,
				provider,
				status: "failed",
				error: message,
			});
		})
		.finally(() => {
			void loopback.close();
		});
}

/**
 * Starts a real RFC 8252 one-shot `127.0.0.1` loopback OAuth flow using `oauth-loopback.ts`.
 * Returns the real authorization URL bound to the ephemeral loopback port and completes
 * token exchange + Grant creation asynchronously when the browser hits the callback URL.
 */
export async function startPluginOAuthLoopbackConnect(
	ctx: NshHostContext,
	deps: PluginOAuthFlowDeps,
	provider: string,
	input: AccountsConnectInput,
): Promise<AccountsConnectResult> {
	const policy = getTrustedProvider(provider);
	if (policy?.method !== "oauth" || !policy.oauth) {
		throw new NshHostError("UNSUPPORTED_PROVIDER", `Provider "${provider}" does not support OAuth`);
	}
	if (deps.isProtectorAvailable && !deps.isProtectorAvailable()) {
		throw new NshHostError(
			"KEYCHAIN_UNAVAILABLE",
			"No usable system keychain; OAuth credentials cannot be saved",
		);
	}
	if (input.consumerId?.trim()) {
		const scope = input.scope ?? (input.projectCwd ? "project" : "global");
		if (scope === "project" && !input.projectCwd?.trim()) {
			throw new NshHostError("INVALID_ARGS", "projectCwd is required for project-scoped grants");
		}
		assertTrustedProviderPolicy({
			provider,
			domains: normalizeGrantDomains(input.domains?.length ? input.domains : policy.allowedDomains),
			delivery: input.delivery ?? policy.defaultDelivery,
			envKeys: input.envKeys?.length ? input.envKeys : policy.allowedEnvKeys,
		});
	}
	const clientId = resolveConfiguredOAuthClientId(provider, input.metadata);
	const timeoutMs = Number(input.metadata?.timeoutMs ?? 0) || undefined;
	const loopback = await startOAuthLoopbackServer({ timeoutMs });

	let start: ReturnType<OAuthBroker["startAuthorization"]>;
	try {
		start = deps.oauthBroker.startAuthorization({
			provider,
			clientId,
			redirectPort: loopback.port,
			redirectUri: loopback.redirectUri,
			label: input.label,
		});
		loopback.setExpectedState(start.state);
	} catch (err) {
		await loopback.close();
		throw err;
	}

	ctx.onClose?.(() => {
		void loopback.close();
	});
	attachLoopbackCompletion(loopback, deps, provider, policy, input);

	const account: AccountSummaryDto = {
		accountId: `pending:${start.state}`,
		provider,
		label: input.label?.trim() || provider,
		maskedHint: "oauth",
		method: "oauth",
		...(policy.issuer ? { issuer: policy.issuer } : {}),
		createdAt: new Date().toISOString(),
	};
	return { ok: true, account, authorizationUrl: start.authorizationUrl };
}
