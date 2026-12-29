import type { GrantSummaryDto } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { AccountStore, ResolvedAccountSecret } from "../extensions/account-store";
import { areSameProjectPathsSync } from "../project/project-path";
import type { HostMcpTransportPool, McpTransportAuthDecision } from "../session-engine/mcp-transport-pool";
import type { McpServerEntry } from "../session-engine/sdk";
import type { GrantService } from "./grant-service";
import { clearKnownAccountProviders, recordKnownAccountProviders } from "./managed-env-hint";
import { canonicalizeProviderId } from "./provider-registry";
import { PluginRegistryStore } from "./registry";
import { buildSanitizedChildEnv, type InjectionResult, SecretInjector } from "./secret-injector";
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

export interface ConsumerCandidate {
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

function isHardBlockingStatus(status: GrantSummaryDto["status"]): boolean {
	return status !== "active" && status !== "revoked" && status !== "expired";
}

function pickHighestPriorityGrant(grants: readonly GrantSummaryDto[]): GrantSummaryDto | undefined {
	return (
		grants.find((g) => g.status === "paused_domain_drift") ??
		grants.find((g) => isHardBlockingStatus(g.status)) ??
		grants.find((g) => g.status === "active") ??
		grants.find((g) => g.status === "revoked") ??
		grants.find((g) => g.status === "expired") ??
		grants[0]
	);
}

export function selectRelevantGrantsByProvider(
	grants: readonly GrantSummaryDto[],
	candidates: readonly ConsumerCandidate[],
	cwd: string,
): readonly GrantSummaryDto[] {
	const normCandidates = candidates.map((c) => ({
		consumerId: c.consumerId,
		provider: c.provider ? canonicalizeProviderId(c.provider) : undefined,
	}));
	const matching = grants.filter((g) => {
		if (g.scope === "project") {
			if (!g.projectCwd || !areSameProjectPathsSync(g.projectCwd, cwd)) return false;
		} else if (g.scope === "global") {
			if (g.projectCwd != null) return false;
		} else {
			return false;
		}
		const normProvider = canonicalizeProviderId(g.provider);
		if (!normProvider) return false;
		return normCandidates.some(
			(c) => c.consumerId === g.consumerId && (!c.provider || normProvider === c.provider),
		);
	});
	if (matching.length === 0) return [];
	const byProvider = new Map<string, GrantSummaryDto[]>();
	for (const g of matching) {
		const provider = canonicalizeProviderId(g.provider);
		const list = byProvider.get(provider);
		if (list) list.push(g);
		else byProvider.set(provider, [g]);
	}
	const selected: GrantSummaryDto[] = [];
	for (const provider of [...byProvider.keys()].sort()) {
		const group = byProvider.get(provider) ?? [];
		const projectGrants = group.filter(
			(g) => g.scope === "project" && Boolean(g.projectCwd && areSameProjectPathsSync(g.projectCwd, cwd)),
		);
		const winner = pickHighestPriorityGrant(projectGrants.length > 0 ? projectGrants : group);
		if (winner) selected.push(winner);
	}
	return selected;
}

export function selectRelevantGrant(
	grants: readonly GrantSummaryDto[],
	candidates: readonly ConsumerCandidate[],
	cwd: string,
): GrantSummaryDto | undefined {
	return pickHighestPriorityGrant(selectRelevantGrantsByProvider(grants, candidates, cwd));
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

function applyGrantsToEntry(
	entry: McpServerEntry,
	grantsWithSecrets: ReadonlyArray<{
		readonly grant: GrantSummaryDto;
		readonly secret: ResolvedAccountSecret;
	}>,
	injector: SecretInjector,
	trackGrantRelease?: (grantId: string, release: () => void) => void,
): McpTransportAuthDecision {
	const cfg = entry.config;
	const targetUrl = "url" in cfg && cfg.url ? cfg.url : undefined;
	const mergedEnv: Record<string, string> = {};
	let mergedHeaders: Record<string, string> = {};
	const results: Array<{ readonly grantId: string; readonly injected: InjectionResult }> = [];
	for (const { grant, secret } of grantsWithSecrets) {
		const injected = injector.buildInjectionFromResolved(grant, secret, {
			...(targetUrl ? { targetUrl } : {}),
		});
		if (!injected.allowed) {
			for (const prev of results) prev.injected.release();
			return { allowed: false, reason: injected.reason, injectedCount: 0 };
		}
		results.push({ grantId: grant.grantId, injected });
		Object.assign(mergedEnv, injected.env);
		mergedHeaders = mergeInjectedHeaders(mergedHeaders, injected.headers);
	}
	for (const { grantId, injected } of results) trackGrantRelease?.(grantId, injected.release);
	if ("url" in cfg && cfg.url) {
		const nextEntry: McpServerEntry = {
			...entry,
			config: { ...cfg, headers: mergeInjectedHeaders(cfg.headers, mergedHeaders) },
		};
		return { allowed: true, entry: nextEntry, injectedCount: Object.keys(mergedHeaders).length };
	}
	const baseEnv = "env" in cfg ? (cfg.env ?? {}) : {};
	const nextEntry: McpServerEntry =
		"command" in cfg
			? { ...entry, config: { ...cfg, env: buildSanitizedChildEnv(baseEnv, mergedEnv) } }
			: entry;
	return { allowed: true, entry: nextEntry, injectedCount: Object.keys(mergedEnv).length };
}

function createAuthorizeTransportHook(deps: {
	readonly registry: PluginRegistryStore | undefined;
	readonly grantService: GrantService;
	readonly accountStore: AccountStore;
	readonly injector: SecretInjector;
	readonly secretCache: Map<string, ResolvedAccountSecret>;
	readonly cacheResolvedAccount: (accountId: string, resolved: ResolvedAccountSecret) => void;
	readonly trackGrantRelease: (grantId: string, release: () => void) => void;
}) {
	return ({ serverName, entry, cwd }: { serverName: string; entry: McpServerEntry; cwd: string }) => {
		const candidates = resolveCandidatesForServer(deps.registry, serverName);
		const { grants } = deps.grantService.listGrants({ projectCwd: cwd });
		const selected = selectRelevantGrantsByProvider(grants, candidates, cwd);
		if (selected.length === 0) return { allowed: true };
		const blocked = selected.find((g) => isHardBlockingStatus(g.status));
		if (blocked) return { allowed: false, reason: blocked.status, injectedCount: 0 };
		const activeGrants = selected.filter((g) => g.status === "active");
		if (activeGrants.length === 0) {
			return { allowed: false, reason: selected[0]?.status ?? "revoked", injectedCount: 0 };
		}
		const resolvedPairs: Array<{ readonly grant: GrantSummaryDto; readonly secret: ResolvedAccountSecret }> =
			[];
		for (const grant of activeGrants) {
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
			resolvedPairs.push({ grant, secret });
		}
		return applyGrantsToEntry(entry, resolvedPairs, deps.injector, deps.trackGrantRelease);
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

function createGrantReleaseTracker() {
	const grantReleases = new Map<string, () => void>();
	const track = (grantId: string, release: () => void): void => {
		grantReleases.set(grantId, release);
	};
	const release = (grantId: string): void => {
		const fn = grantReleases.get(grantId);
		if (!fn) return;
		grantReleases.delete(grantId);
		fn();
	};
	const releaseAll = (): void => {
		for (const grantId of [...grantReleases.keys()]) release(grantId);
	};
	return { track, release, releaseAll };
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
	const grantTracker = createGrantReleaseTracker();

	const warmAllActiveAccounts = async (): Promise<void> => {
		const { grants } = opts.grantService.listGrants();
		const activeIds = new Set(grants.filter((g) => g.status === "active").map((g) => g.accountId));
		await Promise.all([...activeIds].map((id) => warmAccount(id).catch(() => undefined)));
		if (opts.agentDir) {
			const listed = await opts.accountStore.listAccounts().catch(() => undefined);
			if (listed) {
				recordKnownAccountProviders(
					opts.agentDir,
					listed.accounts.map((a) => a.provider),
				);
			}
		}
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
			trackGrantRelease: grantTracker.track,
		}),
	);

	const offFreeze = opts.grantService.onFreezeOrRotate((ev) => {
		grantTracker.release(ev.grantId);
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
			grantTracker.releaseAll();
			for (const accountId of [...secretCache.keys()]) purgeAccount(accountId);
			if (opts.agentDir) clearKnownAccountProviders(opts.agentDir);
		},
	};
}
