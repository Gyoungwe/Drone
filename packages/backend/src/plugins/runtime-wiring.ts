import type { GrantSummaryDto } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { AccountStore, ResolvedAccountSecret } from "../extensions/account-store";
import { isLoopbackHttpUrl } from "../nsh-host/handlers/settings-guards";
import type { HostMcpTransportPool, McpTransportAuthDecision } from "../session-engine/mcp-transport-pool";
import type { McpServerEntry } from "../session-engine/sdk";
import { type GrantService, normalizeGrantDomain } from "./grant-service";
import { buildSanitizedChildEnv, isHijackEnvKey, SecretInjector } from "./secret-injector";
import { SecretRedactor } from "./stream-redactor";

export interface PluginSecurityRuntimeOptions {
	readonly accountStore: AccountStore;
	readonly grantService: GrantService;
	readonly pool: HostMcpTransportPool;
	readonly redactor?: SecretRedactor;
}

export interface PluginSecurityRuntime {
	readonly injector: SecretInjector;
	readonly redactor: SecretRedactor;
	warmAccount(accountId: string): Promise<void>;
	warmAllActiveAccounts(): Promise<void>;
	purgeAccount(accountId: string): void;
	dispose(): void;
}

function pickHighestPriorityGrant(grants: readonly GrantSummaryDto[]): GrantSummaryDto | undefined {
	return (
		grants.find((g) => g.status === "paused_domain_drift") ??
		grants.find((g) => g.status === "active") ??
		grants[0]
	);
}

function selectRelevantGrant(
	grants: readonly GrantSummaryDto[],
	serverName: string,
	cwd: string,
): GrantSummaryDto | undefined {
	const matching = grants.filter(
		(g) => g.consumerId === serverName && (g.scope === "global" || !g.projectCwd || g.projectCwd === cwd),
	);
	if (matching.length === 0) return undefined;
	const projectGrants = matching.filter((g) => g.scope === "project" && g.projectCwd === cwd);
	if (projectGrants.length > 0) return pickHighestPriorityGrant(projectGrants);
	return pickHighestPriorityGrant(matching);
}

function applyGrantToEntry(
	entry: McpServerEntry,
	grant: GrantSummaryDto,
	secret: ResolvedAccountSecret,
	redactor: SecretRedactor,
): McpTransportAuthDecision {
	const cfg = entry.config;
	if ("url" in cfg && cfg.url) {
		let host: string;
		try {
			const parsed = new URL(cfg.url);
			if (parsed.username || parsed.password) {
				return { allowed: false, reason: "invalid_target_url", injectedCount: 0 };
			}
			if (parsed.protocol === "http:" && !isLoopbackHttpUrl(cfg.url, parsed)) {
				return { allowed: false, reason: "invalid_target_url", injectedCount: 0 };
			}
			host = normalizeGrantDomain(parsed.origin);
		} catch {
			return { allowed: false, reason: "invalid_target_url", injectedCount: 0 };
		}
		if (!grant.domains.includes(host)) {
			return { allowed: false, reason: "target_domain_not_in_grant", injectedCount: 0 };
		}
		const token = secret.secret.accessToken ?? secret.secret.apiKey;
		if (!token) return { allowed: false, reason: "account_secret_missing", injectedCount: 0 };
		redactor.register(token, `grant:${grant.grantId}:token`);
		const headerName = grant.delivery === "header" ? "X-API-Key" : "Authorization";
		const headerVal = grant.delivery === "header" ? token : `Bearer ${token}`;
		const nextEntry: McpServerEntry = {
			...entry,
			config: { ...cfg, headers: { ...(cfg.headers ?? {}), [headerName]: headerVal } },
		};
		return { allowed: true, entry: nextEntry, injectedCount: 1 };
	}

	const injectedEnv: Record<string, string> = {};
	const primary =
		grant.delivery === "email_param"
			? (secret.secret.email ?? secret.secret.apiKey)
			: (secret.secret.apiKey ?? secret.secret.accessToken);
	for (const key of grant.envKeys) {
		if (isHijackEnvKey(key)) continue;
		const val =
			secret.secret.extra?.[key] ??
			(key.endsWith("_LIBRARY_ID") || key.endsWith("_LIBRARY_TYPE") ? undefined : primary);
		if (!val) continue;
		injectedEnv[key] = val;
		if (!key.endsWith("_LIBRARY_ID") && !key.endsWith("_LIBRARY_TYPE")) {
			redactor.register(val, `grant:${grant.grantId}:env:${key}`);
		}
	}
	const count = Object.keys(injectedEnv).length;
	const baseEnv = "env" in cfg ? (cfg.env ?? {}) : {};
	const nextEntry: McpServerEntry =
		"command" in cfg
			? { ...entry, config: { ...cfg, env: buildSanitizedChildEnv(baseEnv, injectedEnv) } }
			: entry;
	return { allowed: true, entry: nextEntry, injectedCount: count };
}

/**
 * Wires `GrantService`, `SecretInjector`, and `SecretRedactor` live into `HostMcpTransportPool`.
 * - Denies transport creation with 0 injection whenever a matching grant is `paused_domain_drift`, `revoked`, or `expired`.
 * - Immediately disposes active transports and purges cached secrets on grant freeze, rotation, or revocation.
 */
export function wirePluginSecurityRuntime(opts: PluginSecurityRuntimeOptions): PluginSecurityRuntime {
	const redactor = opts.redactor ?? new SecretRedactor();
	const injector = new SecretInjector(opts.accountStore, opts.grantService, redactor);
	const secretCache = new Map<string, ResolvedAccountSecret>();
	const redactorUnregisters = new Map<string, Array<() => void>>();

	const purgeAccount = (accountId: string): void => {
		const cached = secretCache.get(accountId);
		if (cached) {
			for (const raw of [cached.secret.apiKey, cached.secret.accessToken, cached.secret.refreshToken]) {
				if (raw) redactor.retainRetired(raw);
			}
		}
		secretCache.delete(accountId);
		const fns = redactorUnregisters.get(accountId);
		if (fns) {
			for (const fn of fns) fn();
			redactorUnregisters.delete(accountId);
		}
	};

	const warmAccount = async (accountId: string): Promise<void> => {
		purgeAccount(accountId);
		const resolved = await opts.accountStore.resolveSecret(accountId);
		if (!resolved) return;
		secretCache.set(accountId, resolved);
		const fns: Array<() => void> = [];
		for (const raw of [resolved.secret.apiKey, resolved.secret.accessToken, resolved.secret.refreshToken]) {
			if (raw) fns.push(redactor.register(raw));
		}
		redactorUnregisters.set(accountId, fns);
	};

	const warmAllActiveAccounts = async (): Promise<void> => {
		const { grants } = opts.grantService.listGrants();
		const activeIds = new Set(grants.filter((g) => g.status === "active").map((g) => g.accountId));
		await Promise.all([...activeIds].map((id) => warmAccount(id).catch(() => undefined)));
	};

	opts.pool.setRedactor(redactor);
	opts.pool.setAuthorizeTransport(({ serverName, entry, cwd }) => {
		const { grants } = opts.grantService.listGrants({ consumerId: serverName, projectCwd: cwd });
		const grant = selectRelevantGrant(grants, serverName, cwd);
		if (!grant) return { allowed: true };
		if (grant.status !== "active") {
			return { allowed: false, reason: grant.status, injectedCount: 0 };
		}
		const secret = secretCache.get(grant.accountId);
		if (!secret) {
			return { allowed: false, reason: "account_secret_not_warmed", injectedCount: 0 };
		}
		return applyGrantToEntry(entry, grant, secret, redactor);
	});

	const offFreeze = opts.grantService.onFreezeOrRotate((ev) => {
		void opts.pool.disposeServer(ev.consumerId);
		if (ev.reason === "revoked" || ev.reason === "expired" || ev.reason === "domain_drift") {
			const remaining = opts.grantService.listGrants().grants.filter((g) => g.status === "active");
			const activeAccountIds = new Set(remaining.map((g) => g.accountId));
			for (const accountId of [...secretCache.keys()]) {
				if (!activeAccountIds.has(accountId)) purgeAccount(accountId);
			}
		}
	});

	void warmAllActiveAccounts();

	return {
		injector,
		redactor,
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
