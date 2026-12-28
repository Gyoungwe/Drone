import { join } from "node:path";
import type {
	AccountsConnectInput,
	AccountsConnectResult,
	AccountsDisconnectProviderInput,
	AccountsDisconnectProviderResult,
	AccountsListInput,
	AccountsListResult,
	AccountsResignInput,
	AccountsResignResult,
	AccountsRevokeInput,
	AccountsRevokeResult,
	AccountsRunMigrationInput,
	AccountsSwitchInput,
	AccountsSwitchResult,
	GrantSummaryDto,
	PluginAccountStatus,
	PluginGrantStatus,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { AccountStore } from "../../extensions/account-store";
import { HostCredentialVault } from "../../extensions/credential-vault";
import { AccountMigrationService } from "../../plugins/account-migration";
import { GrantService } from "../../plugins/grant-service";
import { OAuthBroker } from "../../plugins/oauth-broker";
import { canonicalizeProviderId, getTrustedProvider } from "../../plugins/provider-registry";
import { PluginRegistryStore } from "../../plugins/registry";
import { type PluginSecurityRuntime, resolveServerIdsForConsumer } from "../../plugins/runtime-wiring";
import { getSciencePack } from "../../plugins/science-packs";
import { hostMcpTransportPool } from "../../session-engine/mcp-transport-pool";
import { localFileKeyProtector } from "../../storage/host-signing-key";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import type { PluginHandlerDeps } from "./plugins";
import { startPluginOAuthLoopbackConnect } from "./plugins-oauth-flow";

export interface PluginAccountsDeps {
	readonly vault: HostCredentialVault;
	readonly accountStore: AccountStore;
	readonly grantService: GrantService;
	readonly oauthBroker: OAuthBroker;
	readonly migrationService: AccountMigrationService;
	readonly securityRuntime?: PluginSecurityRuntime;
}

const asObj = <T>(raw: unknown): T => (raw && typeof raw === "object" ? raw : {}) as T;

export function createDefaultPluginAccountsDeps(agentDir: string): PluginAccountsDeps {
	const vault = new HostCredentialVault(
		join(agentDir, "drone", "host-credentials.enc"),
		() => localFileKeyProtector,
	);
	const accountStore = new AccountStore(vault);
	const grantService = new GrantService(agentDir);
	const oauthBroker = new OAuthBroker({ accountStore, grantService });
	const migrationService = new AccountMigrationService(agentDir, vault, accountStore, grantService);
	return { vault, accountStore, grantService, oauthBroker, migrationService };
}

function emitChanged(
	ctx: NshHostContext,
	p: {
		readonly scope: "global" | "project";
		readonly revision: number;
		readonly provider?: string;
		readonly accountId?: string;
		readonly grantId?: string;
		readonly status?: PluginGrantStatus | "failed";
		readonly error?: string;
	},
): void {
	ctx.emitEvent({ type: "accounts.changed", ...p });
}

function normalizeConsumerId(agentDir: string, rawConsumerId: string | undefined): string | undefined {
	const trimmed = rawConsumerId?.trim();
	if (!trimmed) return undefined;
	const rec = new PluginRegistryStore(agentDir)
		.read()
		.plugins.find((p) => p.installId === trimmed || p.pluginKey === trimmed);
	return rec ? rec.pluginKey : trimmed;
}

async function disposeServersForConsumers(
	agentDir: string,
	consumerIds: Iterable<string>,
	provider?: string,
): Promise<void> {
	const registry = new PluginRegistryStore(agentDir);
	const serverIds = new Set<string>();
	for (const cid of consumerIds) {
		for (const sid of resolveServerIdsForConsumer(registry, cid, provider)) {
			serverIds.add(sid);
		}
	}
	for (const sid of serverIds) await hostMcpTransportPool.disposeServer(sid);
}

function deriveStatus(required: readonly string[], grants: readonly GrantSummaryDto[]): PluginAccountStatus {
	if (grants.some((g) => g.status === "paused_domain_drift")) return "paused_drift";
	if (grants.some((g) => g.status === "expired")) return "expired";
	if (required.length === 0) return grants.some((g) => g.status === "active") ? "ready" : "not_required";
	const active = new Set(grants.filter((g) => g.status === "active").map((g) => g.provider));
	return required.every((p) => active.has(canonicalizeProviderId(p))) ? "ready" : "missing";
}

/** Factory for `PluginHandlerDeps["accountResolver"]` consumed by `handlers/plugins.ts`. */
export function createPluginAccountResolver(
	agentDir: string,
	deps: Pick<PluginAccountsDeps, "accountStore" | "grantService">,
): NonNullable<PluginHandlerDeps["accountResolver"]> {
	const registry = new PluginRegistryStore(agentDir);
	return {
		async resolve(pluginKey: string, cwd?: string) {
			const record = registry
				.read()
				.plugins.find((p) => p.pluginKey === pluginKey || p.installId === pluginKey);
			const canonicalKey = record?.pluginKey ?? pluginKey;
			const pack = getSciencePack(canonicalKey);
			const reqs = record?.manifest.providers ?? [];
			const providerIds = new Set<string>(reqs.map((p) => canonicalizeProviderId(p.provider)));
			if (providerIds.size === 0 && pack)
				for (const id of pack.providerIds) providerIds.add(canonicalizeProviderId(id));
			const consumerIds = new Set<string>([canonicalKey, pluginKey]);
			if (record?.installId) consumerIds.add(record.installId);
			const seenGrantIds = new Set<string>();
			const grants: GrantSummaryDto[] = [];
			for (const cid of consumerIds) {
				for (const g of deps.grantService.listGrants({ consumerId: cid, projectCwd: cwd }).grants) {
					if (seenGrantIds.has(g.grantId)) continue;
					if (providerIds.size > 0 && !providerIds.has(g.provider)) continue;
					seenGrantIds.add(g.grantId);
					grants.push(g);
				}
			}
			const accounts = (await deps.accountStore.listAccounts()).accounts.filter((a) =>
				providerIds.has(a.provider),
			);
			return {
				accountStatus: deriveStatus(
					reqs.filter((p) => p.required).map((p) => p.provider),
					grants,
				),
				accounts,
				grants,
			};
		},
	};
}

async function handleConnect(
	ctx: NshHostContext,
	deps: PluginAccountsDeps,
	raw: unknown,
): Promise<AccountsConnectResult> {
	const input = asObj<AccountsConnectInput>(raw);
	const provider = canonicalizeProviderId(String(input.provider ?? ""));
	if (!provider) throw new NshHostError("INVALID_ARGS", "provider is required");
	const policy = getTrustedProvider(provider);

	const normalizedConsumerId = normalizeConsumerId(ctx.agentDir, input.consumerId);
	if (input.method === "oauth" && !input.secret?.trim()) {
		return startPluginOAuthLoopbackConnect(
			ctx,
			{
				oauthBroker: deps.oauthBroker,
				grantService: deps.grantService,
				securityRuntime: deps.securityRuntime,
				isProtectorAvailable: () => deps.accountStore.isProtectorAvailable(),
				getRevision: () => deps.accountStore.getRevision(),
				onChanged: (payload) => emitChanged(ctx, payload),
			},
			provider,
			{ ...input, ...(normalizedConsumerId ? { consumerId: normalizedConsumerId } : {}) },
		);
	}

	const secretVal = input.method === "email" ? input.email?.trim() : input.secret?.trim();
	if (!secretVal) throw new NshHostError("INVALID_ARGS", "Credential secret or email is required");
	const saved = await deps.accountStore.saveAccount({
		provider,
		label: input.label?.trim() || provider,
		method: input.method,
		...(policy?.issuer ? { issuer: policy.issuer } : {}),
		...(input.metadata ? { metadata: input.metadata } : {}),
		secret:
			input.method === "email"
				? { email: secretVal }
				: input.method === "oauth"
					? { accessToken: secretVal }
					: { apiKey: secretVal, ...(input.metadata ? { extra: input.metadata } : {}) },
	});
	const grant = normalizedConsumerId
		? await deps.grantService.createGrant({
				accountId: saved.account.accountId,
				provider,
				consumerKind: input.consumerKind ?? "plugin",
				consumerId: normalizedConsumerId,
				scope: input.scope ?? (input.projectCwd ? "project" : "global"),
				projectCwd: input.projectCwd ?? null,
				domains: input.domains?.length ? input.domains : (policy?.allowedDomains ?? []),
				delivery: input.delivery ?? policy?.defaultDelivery ?? "env",
				envKeys: input.envKeys?.length ? input.envKeys : (policy?.allowedEnvKeys ?? []),
				revision: input.revision,
			})
		: undefined;
	await deps.securityRuntime?.warmAccount(saved.account.accountId);
	emitChanged(ctx, {
		scope: grant?.scope ?? "global",
		revision: saved.revision,
		provider,
		accountId: saved.account.accountId,
		...(grant ? { grantId: grant.grantId, status: grant.status } : {}),
	});
	return { ok: true, account: saved.account, ...(grant ? { grant } : {}) };
}

async function handleDisconnect(
	ctx: NshHostContext,
	deps: PluginAccountsDeps,
	raw: unknown,
): Promise<AccountsDisconnectProviderResult> {
	const input = asObj<AccountsDisconnectProviderInput>(raw);
	const provider = canonicalizeProviderId(String(input.provider ?? ""));
	if (!provider) throw new NshHostError("INVALID_ARGS", "provider is required");
	const listed = await deps.accountStore.listAccounts(provider);
	const targets = input.accountId
		? listed.accounts.filter((a) => a.accountId === input.accountId)
		: listed.accounts;
	const removedAccountIds: string[] = [];
	const revokedGrantIds: string[] = [];
	let remoteRevokeStatus: "revoked" | "not_applicable" | "failed" = "not_applicable";
	let remoteRevokeError: string | undefined;

	const affectedConsumers = new Set<string>();
	for (const acct of targets) {
		const resolved = await deps.accountStore.resolveSecret(acct.accountId);
		if (resolved?.method === "oauth" && (resolved.secret.refreshToken || resolved.secret.accessToken)) {
			const res = await deps.oauthBroker.revokeRemoteToken(
				provider,
				resolved.secret.refreshToken ?? resolved.secret.accessToken ?? "",
			);
			remoteRevokeStatus = res.status;
			if (res.error) remoteRevokeError = res.error;
		}
		for (const g of deps.grantService.listGrants({ accountId: acct.accountId }).grants) {
			affectedConsumers.add(g.consumerId);
		}
		revokedGrantIds.push(...(await deps.grantService.revokeGrants({ accountId: acct.accountId })));
		deps.securityRuntime?.purgeAccount(acct.accountId);
		if ((await deps.accountStore.deleteAccount(acct.accountId)).removed)
			removedAccountIds.push(acct.accountId);
	}
	if (revokedGrantIds.length === 0 && !input.accountId) {
		for (const g of deps.grantService.listGrants({ provider }).grants) {
			affectedConsumers.add(g.consumerId);
		}
		revokedGrantIds.push(...(await deps.grantService.revokeGrants({ provider })));
	}
	await disposeServersForConsumers(ctx.agentDir, affectedConsumers, provider);
	emitChanged(ctx, {
		scope: "global",
		revision: await deps.accountStore.getRevision(),
		provider,
		status: "revoked",
	});
	return {
		ok: true,
		provider,
		removedAccountIds,
		revokedGrantIds,
		remoteRevokeStatus,
		...(remoteRevokeError ? { remoteRevokeError } : {}),
	};
}

async function handleList(deps: PluginAccountsDeps, raw?: unknown): Promise<AccountsListResult> {
	const input = asObj<AccountsListInput>(raw);
	const provider = input.provider ? canonicalizeProviderId(input.provider) : undefined;
	const grantsRes = deps.grantService.listGrants({
		provider,
		consumerId: input.consumerId,
		projectCwd: input.cwd,
	});
	const counts = new Map<string, number>();
	for (const g of grantsRes.grants) {
		if (g.status === "active") counts.set(g.accountId, (counts.get(g.accountId) ?? 0) + 1);
	}
	const accountsRes = await deps.accountStore.listAccounts(provider, counts);
	return {
		revision: accountsRes.revision + grantsRes.revision,
		accounts: accountsRes.accounts,
		grants: grantsRes.grants,
	};
}

async function handleSwitch(
	ctx: NshHostContext,
	deps: PluginAccountsDeps,
	raw: unknown,
): Promise<AccountsSwitchResult> {
	const input = asObj<AccountsSwitchInput>(raw);
	const acct = await deps.accountStore.getAccountSummary(String(input.accountId ?? ""));
	if (!acct) {
		throw new NshHostError("NOT_FOUND", `Account not found: ${input.accountId}`);
	}
	const requestedProvider = canonicalizeProviderId(String(input.provider ?? ""));
	if (!requestedProvider || canonicalizeProviderId(acct.provider) !== requestedProvider) {
		throw new NshHostError(
			"INVALID_ARGS",
			`Account "${acct.accountId}" belongs to provider "${acct.provider}", not "${requestedProvider}"`,
		);
	}
	const normalizedConsumerId = normalizeConsumerId(ctx.agentDir, input.consumerId) ?? input.consumerId;
	const existingDirect = deps.grantService.listGrants({
		provider: requestedProvider,
		consumerId: input.consumerId,
		projectCwd: input.projectCwd,
	}).grants;
	const targetConsumerId = existingDirect.length > 0 ? input.consumerId : normalizedConsumerId;
	const switched = await deps.grantService.switchAccount({ ...input, consumerId: targetConsumerId });
	await deps.securityRuntime?.warmAccount(switched.grant.accountId);
	await disposeServersForConsumers(
		ctx.agentDir,
		[input.consumerId, targetConsumerId],
		switched.grant.provider,
	);
	emitChanged(ctx, {
		scope: switched.grant.scope,
		revision: switched.generation,
		provider: switched.grant.provider,
		accountId: switched.grant.accountId,
		grantId: switched.grant.grantId,
		status: switched.grant.status,
	});
	return { ok: true, grant: switched.grant, generation: switched.generation };
}

export function createPluginAccountHandlers(
	ctx: NshHostContext,
	deps: PluginAccountsDeps = createDefaultPluginAccountsDeps(ctx.agentDir),
): Record<string, RpcHandler> {
	return {
		"accounts.list": (raw?: unknown) => handleList(deps, raw),
		"accounts.connect": (raw: unknown) => handleConnect(ctx, deps, raw),
		"accounts.switch": (raw: unknown) => handleSwitch(ctx, deps, raw),
		"accounts.revoke": async (raw: unknown): Promise<AccountsRevokeResult> => {
			const input = asObj<AccountsRevokeInput>(raw);
			if (!input.grantId && !input.provider && !input.consumerId && !input.projectCwd) {
				throw new NshHostError("INVALID_ARGS", "At least one grant filter field is required to revoke");
			}
			const consumers = new Set(deps.grantService.listGrants(input).grants.map((g) => g.consumerId));
			if (input.consumerId) consumers.add(input.consumerId);
			const revokedGrantIds = await deps.grantService.revokeGrants(input);
			await disposeServersForConsumers(ctx.agentDir, consumers, input.provider);
			emitChanged(ctx, {
				scope: input.projectCwd ? "project" : "global",
				revision: deps.grantService.getGeneration(),
				...(input.provider ? { provider: canonicalizeProviderId(input.provider) } : {}),
				...(input.grantId ? { grantId: input.grantId } : {}),
				status: "revoked",
			});
			return { ok: true, revokedGrantIds };
		},
		"accounts.resign": async (raw: unknown): Promise<AccountsResignResult> => {
			const input = asObj<AccountsResignInput>(raw);
			const grant = await deps.grantService.resignGrant(
				String(input.grantId ?? ""),
				String(input.expectedDomainsHash ?? ""),
				input.revision,
			);
			await deps.securityRuntime?.warmAccount(grant.accountId);
			emitChanged(ctx, {
				scope: grant.scope,
				revision: deps.grantService.getGeneration(),
				provider: grant.provider,
				accountId: grant.accountId,
				grantId: grant.grantId,
				status: grant.status,
			});
			return { ok: true, grant };
		},
		"accounts.disconnectProvider": (raw: unknown) => handleDisconnect(ctx, deps, raw),
		"accounts.migrationPlan": () => deps.migrationService.buildPlan([...ctx.workspaceRoots]),
		"accounts.runMigration": (raw: unknown) => {
			const input = asObj<AccountsRunMigrationInput>(raw);
			return deps.migrationService.runMigration(String(input.planId ?? ""), input.itemIds);
		},
	};
}
