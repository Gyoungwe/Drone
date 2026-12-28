import type { GrantSummaryDto } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { AccountStore, ResolvedAccountSecret } from "../extensions/account-store";
import type { HostMcpTransportPool, McpTransportAuthDecision } from "../session-engine/mcp-transport-pool";
import type { McpServerEntry } from "../session-engine/sdk";
import type { GrantService } from "./grant-service";
import { canonicalizeProviderId } from "./provider-registry";
import { PluginRegistryStore } from "./registry";
import { buildSanitizedChildEnv, SecretInjector } from "./secret-injector";
import { SecretRedactor } from "./stream-redactor";

export interface PluginSecurityRuntimeOptions {
	readonly accountStore: AccountStore;
	readonly grantService: GrantService;
	readonly pool: HostMcpTransportPool;
	readonly agentDir?: string;
	readonly registry?: PluginRegistryStore;
	readonly redactor?: SecretRedactor;
}

export interface PluginSecurityRuntime {
	readonly injector: SecretInjector;
	readonly redactor: SecretRedactor;
	readonly ready: Promise<void>;
	warmAccount(accountId: string): Promise<void>;
	warmAllActiveAccounts(): Promise<void>;
	purgeAccount(accountId: string): void;
	dispose(): void;
}

interface ConsumerCandidate {
	readonly consumerId: string;
	readonly provider?: string;
}

function resolveCandidatesForServer(
	registry: PluginRegistryStore | undefined,
	serverName: string,
): readonly ConsumerCandidate[] {
	const out: ConsumerCandidate[] = [{ consumerId: serverName }];
	if (!registry) return out;
	const seen = new Set<string>([`${serverName}\0`]);
	for (const plugin of registry.read().plugins) {
		for (const mcp of plugin.manifest.mcpServers) {
			if (mcp.id !== serverName) continue;
			const provider = mcp.provider ? canonicalizeProviderId(mcp.provider) : undefined;
			for (const cid of [plugin.pluginKey, plugin.installId]) {
				const key = `${cid}\0${provider ?? ""}`;
				if (seen.has(key)) continue;
				seen.add(key);
				out.push({ consumerId: cid, ...(provider ? { provider } : {}) });
			}
		}
	}
	return out;
}

export function resolveServerIdsForConsumer(
	registry: PluginRegistryStore | undefined,
	consumerId: string,
	provider?: string,
): readonly string[] {
	const ids = new Set<string>([consumerId]);
	if (!registry) return [...ids];
	const normProvider = provider ? canonicalizeProviderId(provider) : undefined;
	for (const plugin of registry.read().plugins) {
		const pluginMatch = plugin.pluginKey === consumerId || plugin.installId === consumerId;
		if (!pluginMatch && !normProvider) continue;
		for (const mcp of plugin.manifest.mcpServers) {
			const mcpProvider = mcp.provider ? canonicalizeProviderId(mcp.provider) : undefined;
			if (pluginMatch && (!normProvider || !mcpProvider || mcpProvider === normProvider)) {
				ids.add(mcp.id);
			} else if (!pluginMatch && normProvider && mcpProvider === normProvider) {
				ids.add(mcp.id);
			}
		}
	}
	return [...ids];
}

function pickHighestPriorityGrant(grants: readonly GrantSummaryDto[]): GrantSummaryDto | undefined {
	return (
		grants.find((g) => g.status === "paused_domain_drift") ??
		grants.find((g) => g.status === "active") ??
		grants.find((g) => g.status === "revoked") ??
		grants.find((g) => g.status === "expired") ??
		grants[0]
	);
}

function selectRelevantGrant(
	grants: readonly GrantSummaryDto[],
	candidates: readonly ConsumerCandidate[],
	cwd: string,
): GrantSummaryDto | undefined {
	const matching = grants.filter((g) => {
		if (g.scope === "project" && g.projectCwd && g.projectCwd !== cwd) return false;
		return candidates.some(
			(c) =>
				c.consumerId === g.consumerId && (!c.provider || canonicalizeProviderId(g.provider) === c.provider),
		);
	});
	if (matching.length === 0) return undefined;
	const projectGrants = matching.filter((g) => g.scope === "project" && g.projectCwd === cwd);
	if (projectGrants.length > 0) return pickHighestPriorityGrant(projectGrants);
	return pickHighestPriorityGrant(matching);
}

function collectRedactionSecrets(secret: ResolvedAccountSecret["secret"]): string[] {
	const out: string[] = [];
	for (const raw of [secret.apiKey, secret.accessToken, secret.refreshToken, secret.email]) {
		if (raw) out.push(raw);
	}
	for (const [k, v] of Object.entries(secret.extra ?? {})) {
		if (v && !k.endsWith("_LIBRARY_ID") && !k.endsWith("_LIBRARY_TYPE")) out.push(v);
	}
	return out;
}

function mergeInjectedHeaders(
	base: Readonly<Record<string, string>> | undefined,
	injected: Readonly<Record<string, string>>,
): Record<string, string> {
	const injectedLower = new Set(Object.keys(injected).map((k) => k.toLowerCase()));
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(base ?? {})) {
		if (!injectedLower.has(k.toLowerCase())) out[k] = v;
	}
	return { ...out, ...injected };
}

function applyGrantToEntry(
	entry: McpServerEntry,
	grant: GrantSummaryDto,
	secret: ResolvedAccountSecret,
	injector: SecretInjector,
): McpTransportAuthDecision {
	const cfg = entry.config;
	const targetUrl = "url" in cfg && cfg.url ? cfg.url : undefined;
	const injected = injector.buildInjectionFromResolved(grant, secret, {
		...(targetUrl ? { targetUrl } : {}),
	});
	if (!injected.allowed) {
		return { allowed: false, reason: injected.reason, injectedCount: 0 };
	}
	if ("url" in cfg && cfg.url) {
		const nextEntry: McpServerEntry = {
			...entry,
			config: { ...cfg, headers: mergeInjectedHeaders(cfg.headers, injected.headers) },
		};
		return { allowed: true, entry: nextEntry, injectedCount: injected.injectedCount };
	}
	const baseEnv = "env" in cfg ? (cfg.env ?? {}) : {};
	const nextEntry: McpServerEntry =
		"command" in cfg
			? { ...entry, config: { ...cfg, env: buildSanitizedChildEnv(baseEnv, injected.env) } }
			: entry;
	return { allowed: true, entry: nextEntry, injectedCount: injected.injectedCount };
}

function createAuthorizeTransportHook(deps: {
	readonly registry: PluginRegistryStore | undefined;
	readonly grantService: GrantService;
	readonly accountStore: AccountStore;
	readonly injector: SecretInjector;
	readonly secretCache: Map<string, ResolvedAccountSecret>;
	readonly cacheResolvedAccount: (accountId: string, resolved: ResolvedAccountSecret) => void;
}) {
	return ({ serverName, entry, cwd }: { serverName: string; entry: McpServerEntry; cwd: string }) => {
		const candidates = resolveCandidatesForServer(deps.registry, serverName);
		const { grants } = deps.grantService.listGrants({ projectCwd: cwd });
		const grant = selectRelevantGrant(grants, candidates, cwd);
		if (!grant) return { allowed: true };
		if (grant.status !== "active") {
			return { allowed: false, reason: grant.status, injectedCount: 0 };
		}
		let secret = deps.secretCache.get(grant.accountId);
		if (!secret) {
			const loaded = deps.accountStore.resolveSecretSync(grant.accountId);
			if (loaded) {
				deps.cacheResolvedAccount(grant.accountId, loaded);
				secret = loaded;
			}
		}
		if (!secret) {
			return { allowed: false, reason: "account_secret_not_warmed", injectedCount: 0 };
		}
		return applyGrantToEntry(entry, grant, secret, deps.injector);
	};
}

function createAccountSecretCache(accountStore: AccountStore, redactor: SecretRedactor) {
	const secretCache = new Map<string, ResolvedAccountSecret>();
	const redactorUnregisters = new Map<string, Array<() => void>>();

	const purgeAccount = (accountId: string): void => {
		const cached = secretCache.get(accountId);
		if (cached) {
			for (const raw of collectRedactionSecrets(cached.secret)) redactor.retainRetired(raw);
		}
		secretCache.delete(accountId);
		const fns = redactorUnregisters.get(accountId);
		if (fns) {
			for (const fn of fns) fn();
			redactorUnregisters.delete(accountId);
		}
	};

	const cacheResolvedAccount = (accountId: string, resolved: ResolvedAccountSecret): void => {
		purgeAccount(accountId);
		secretCache.set(accountId, resolved);
		const fns = collectRedactionSecrets(resolved.secret).map((raw, idx) =>
			redactor.register(raw, `acct:${accountId}:${idx}`),
		);
		redactorUnregisters.set(accountId, fns);
	};

	const warmAccount = async (accountId: string): Promise<void> => {
		purgeAccount(accountId);
		const resolved = await accountStore.resolveSecret(accountId);
		if (!resolved) return;
		cacheResolvedAccount(accountId, resolved);
	};

	return { secretCache, purgeAccount, cacheResolvedAccount, warmAccount };
}

/**
 * Wires `GrantService`, `SecretInjector`, and `SecretRedactor` live into `HostMcpTransportPool`.
 * - Denies transport creation with 0 injection whenever a matching grant is `paused_domain_drift`, `revoked`, or `expired`.
 * - Immediately disposes active transports and purges cached secrets on grant freeze, rotation, or revocation.
 */
export function wirePluginSecurityRuntime(opts: PluginSecurityRuntimeOptions): PluginSecurityRuntime {
	const redactor = opts.redactor ?? new SecretRedactor();
	const injector = new SecretInjector(opts.accountStore, opts.grantService, redactor);
	const registry = opts.registry ?? (opts.agentDir ? new PluginRegistryStore(opts.agentDir) : undefined);
	const { secretCache, purgeAccount, cacheResolvedAccount, warmAccount } = createAccountSecretCache(
		opts.accountStore,
		redactor,
	);

	const warmAllActiveAccounts = async (): Promise<void> => {
		const { grants } = opts.grantService.listGrants();
		const activeIds = new Set(grants.filter((g) => g.status === "active").map((g) => g.accountId));
		await Promise.all([...activeIds].map((id) => warmAccount(id).catch(() => undefined)));
	};

	opts.pool.setRedactor(redactor);
	opts.pool.setAuthorizeTransport(
		createAuthorizeTransportHook({
			registry,
			grantService: opts.grantService,
			accountStore: opts.accountStore,
			injector,
			secretCache,
			cacheResolvedAccount,
		}),
	);

	const offFreeze = opts.grantService.onFreezeOrRotate((ev) => {
		for (const sid of resolveServerIdsForConsumer(registry, ev.consumerId, ev.provider)) {
			void opts.pool.disposeServer(sid);
		}
		if (ev.reason === "revoked" || ev.reason === "expired" || ev.reason === "domain_drift") {
			const remaining = opts.grantService.listGrants().grants.filter((g) => g.status === "active");
			const activeAccountIds = new Set(remaining.map((g) => g.accountId));
			for (const accountId of [...secretCache.keys()]) {
				if (!activeAccountIds.has(accountId)) purgeAccount(accountId);
			}
		}
	});

	const ready = warmAllActiveAccounts();

	return {
		injector,
		redactor,
		ready,
		warmAccount,
		warmAllActiveAccounts,
		purgeAccount,
		dispose() {
			offFreeze();
			opts.pool.setAuthorizeTransport(undefined);
			opts.pool.setRedactor(undefined);
			for (const accountId of [...secretCache.keys()]) purgeAccount(accountId);
		},
	};
}
