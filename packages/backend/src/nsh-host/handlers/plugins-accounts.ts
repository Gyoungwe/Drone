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
	PluginGrantStatus,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { AccountStore } from "../../extensions/account-store";
import { HostCredentialVault } from "../../extensions/credential-vault";
import { AccountMigrationService } from "../../plugins/account-migration";
import { GrantService } from "../../plugins/grant-service";
import { recordKnownAccountProviders } from "../../plugins/managed-env-hint";
import { OAuthBroker } from "../../plugins/oauth-broker";
import { canonicalizeProviderId, getTrustedProvider } from "../../plugins/provider-registry";
import { PluginRegistryStore } from "../../plugins/registry";
import { type PluginSecurityRuntime, resolveServerIdsForConsumer } from "../../plugins/runtime-wiring";
import { hostMcpTransportPool } from "../../session-engine/mcp-transport-pool";
import { localFileKeyProtector } from "../../storage/host-signing-key";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import {
	assertPluginGrantScopeAllowed,
	createPluginAccountResolver,
	normalizeConsumerId,
	resolveDefaultGrantScope,
	resolveSwitchTarget,
} from "./plugins-accounts-resolver";
import { startPluginOAuthLoopbackConnect } from "./plugins-oauth-flow";

export { createPluginAccountResolver };

export interface PluginAccountsDeps {
	readonly vault: HostCredentialVault;
	readonly accountStore: AccountStore;
	readonly grantService: GrantService;
	readonly oauthBroker: OAuthBroker;
	readonly migrationService: AccountMigrationService;
	readonly securityRuntime?: PluginSecurityRuntime;
}

const asObj = <T>(raw: unknown): T => (raw && typeof raw === "object" ? raw : {}) as T;

const syncKnownProviders = async (agentDir: string, accountStore: AccountStore) => {
	const providers = (await accountStore.listAccounts()).accounts.map((a) => a.provider);
	recordKnownAccountProviders(agentDir, providers);
};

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

function buildConnectSecret(input: AccountsConnectInput, secretVal: string) {
	if (input.method === "email") return { email: secretVal };
	if (input.method === "oauth") return { accessToken: secretVal };
	return { apiKey: secretVal, ...(input.metadata ? { extra: input.metadata } : {}) };
}

function startConnectOAuth(
	ctx: NshHostContext,
	deps: PluginAccountsDeps,
	provider: string,
	input: AccountsConnectInput,
	resolvedScope: "global" | "project",
	normalizedConsumerId: string | undefined,
): Promise<AccountsConnectResult> {
	const oauthInput: AccountsConnectInput = {
		...input,
		scope: resolvedScope,
		...(resolvedScope === "global" ? { projectCwd: undefined } : {}),
		...(normalizedConsumerId ? { consumerId: normalizedConsumerId } : {}),
	};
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
		oauthInput,
	);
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
	const consumerKind = input.consumerKind ?? "plugin";
	const resolvedScope = resolveDefaultGrantScope(
		ctx.agentDir,
		normalizedConsumerId,
		input.scope,
		input.projectCwd,
	);
	if (normalizedConsumerId) {
		assertPluginGrantScopeAllowed({
			agentDir: ctx.agentDir,
			consumerKind,
			consumerId: normalizedConsumerId,
			scope: resolvedScope,
			projectCwd: input.projectCwd,
			requireInstalled: true,
		});
	}
	if (input.method === "oauth" && !input.secret?.trim()) {
		return startConnectOAuth(ctx, deps, provider, input, resolvedScope, normalizedConsumerId);
	}
	const secretVal = input.method === "email" ? input.email?.trim() : input.secret?.trim();
	if (!secretVal) throw new NshHostError("INVALID_ARGS", "Credential secret or email is required");
	const saved = await deps.accountStore.saveAccount({
		provider,
		label: input.label?.trim() || provider,
		method: input.method,
		...(policy?.issuer ? { issuer: policy.issuer } : {}),
		...(input.metadata ? { metadata: input.metadata } : {}),
		secret: buildConnectSecret(input, secretVal),
	});
	const grant = normalizedConsumerId
		? await deps.grantService.createGrant({
				accountId: saved.account.accountId,
				provider,
				consumerKind: input.consumerKind ?? "plugin",
				consumerId: normalizedConsumerId,
				scope: resolvedScope,
				projectCwd: resolvedScope === "project" ? (input.projectCwd ?? null) : null,
				domains: input.domains?.length ? input.domains : (policy?.allowedDomains ?? []),
				delivery: input.delivery ?? policy?.defaultDelivery ?? "env",
				envKeys: input.envKeys?.length ? input.envKeys : (policy?.allowedEnvKeys ?? []),
				revision: input.revision,
			})
		: undefined;
	await deps.securityRuntime?.warmAccount(saved.account.accountId);
	await syncKnownProviders(ctx.agentDir, deps.accountStore);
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
	await syncKnownProviders(ctx.agentDir, deps.accountStore);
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

async function handleList(
	ctx: NshHostContext,
	deps: PluginAccountsDeps,
	raw?: unknown,
): Promise<AccountsListResult> {
	const input = asObj<AccountsListInput & { readonly includeOtherProjects?: boolean }>(raw);
	const rawProvider = typeof input.provider === "string" ? input.provider.trim() : "";
	const provider = rawProvider ? canonicalizeProviderId(rawProvider) : undefined;
	const consumerId = typeof input.consumerId === "string" ? input.consumerId.trim() || undefined : undefined;
	const rawCwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
	const projectCwd = input.includeOtherProjects === true ? undefined : rawCwd || undefined;
	const grantsRes = deps.grantService.listGrants({ provider, consumerId, projectCwd });
	const counts = new Map<string, number>();
	for (const g of grantsRes.grants) {
		if (g.status === "active") counts.set(g.accountId, (counts.get(g.accountId) ?? 0) + 1);
	}
	const accountsRes = await deps.accountStore.listAccounts(provider, counts);
	if (!provider)
		recordKnownAccountProviders(
			ctx.agentDir,
			accountsRes.accounts.map((a) => a.provider),
		);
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
	const rawConsumerId = typeof input.consumerId === "string" ? input.consumerId.trim() : "";
	if (!rawConsumerId) throw new NshHostError("INVALID_ARGS", "consumerId is required");
	const consumerKind = input.consumerKind ?? "plugin";
	const { targetConsumerId, resolvedScope } = resolveSwitchTarget({
		agentDir: ctx.agentDir,
		grantService: deps.grantService,
		provider: requestedProvider,
		consumerKind,
		rawConsumerId,
		explicitScope: input.scope,
		projectCwd: input.projectCwd,
	});
	const switched = await deps.grantService.switchAccount({
		...input,
		consumerKind,
		consumerId: targetConsumerId,
		scope: resolvedScope,
		projectCwd: resolvedScope === "project" ? input.projectCwd : undefined,
	});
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
		"accounts.list": (raw?: unknown) => handleList(ctx, deps, raw),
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
