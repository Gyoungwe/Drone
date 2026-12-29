import type { GrantSummaryDto } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { AccountStore, ResolvedAccountSecret } from "../extensions/account-store";
import { isBlockedEnvKey, isLoopbackHttpUrl, isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { type GrantService, normalizeGrantDomain } from "./grant-service";
import type { StoredGrantRecord } from "./provider-registry";
import type { SecretRedactor } from "./stream-redactor";

const SAFE_BASE_ENV_KEYS = new Set([
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TMPDIR",
	"TEMP",
	"TMP",
	"TERM",
	"SYSTEMROOT",
	"COMSPEC",
	"WINDIR",
]);

const HIJACK_ENV_KEYS = new Set([
	"NODE_OPTIONS",
	"NODE_EXTRA_CA_CERTS",
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"LD_AUDIT",
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"DYLD_FRAMEWORK_PATH",
	"BASH_ENV",
	"BASHOPTS",
	"ENV",
	"PROMPT_COMMAND",
	"GCONV_PATH",
	"GLIBC_TUNABLES",
	"PYTHONSTARTUP",
	"PYTHONPATH",
	"PYTHONHOME",
	"RUBYOPT",
	"RUBYPATH",
	"PERL5OPT",
	"PERL5DB",
	"R_PROFILE",
	"R_PROFILE_USER",
	"R_ENVIRON",
	"R_ENVIRON_USER",
	"CLASSPATH",
	"ZDOTDIR",
	"IFS",
]);

export function isHijackEnvKey(key: string): boolean {
	if (isPrototypeKey(key)) return true;
	const upper = key.toUpperCase();
	if (SAFE_BASE_ENV_KEYS.has(upper)) return false;
	return (
		HIJACK_ENV_KEYS.has(upper) ||
		upper.startsWith("DYLD_") ||
		upper.startsWith("LD_") ||
		upper.startsWith("BASH_FUNC_") ||
		upper.startsWith("R_PROFILE") ||
		upper.startsWith("R_ENVIRON") ||
		isBlockedEnvKey(key)
	);
}

/**
 * Build a sanitized child-process environment:
 * - Drops all startup-hijack variables (`NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_*`, `BASH_ENV`, `PYTHONSTARTUP`, ...)
 * - Keeps only minimal safe runtime vars from `baseEnv` plus explicitly granted `injectedEnv`.
 */
export function buildSanitizedChildEnv(
	baseEnv: Readonly<Record<string, string | undefined>>,
	injectedEnv: Readonly<Record<string, string>>,
): Record<string, string> {
	const out: Record<string, string> = Object.create(null) as Record<string, string>;
	for (const [k, v] of Object.entries(baseEnv)) {
		if (v === undefined || isHijackEnvKey(k) || !SAFE_BASE_ENV_KEYS.has(k.toUpperCase())) continue;
		out[k] = v;
	}
	for (const [k, v] of Object.entries(injectedEnv)) {
		if (isHijackEnvKey(k) || isBlockedEnvKey(k)) continue;
		out[k] = v;
	}
	return { ...out };
}

export interface InjectionResult {
	readonly allowed: boolean;
	readonly reason?: string;
	readonly grantId?: string;
	readonly generation?: number;
	readonly injectedCount: number;
	readonly env: Readonly<Record<string, string>>;
	readonly headers: Readonly<Record<string, string>>;
	readonly release: () => void;
}

export interface ScopedServerOwnership {
	readonly scopeId: string;
	readonly serverId: string;
	readonly consumerKind: "plugin" | "mcp_server" | "connector";
	readonly consumerId: string;
	readonly provider: string;
	readonly projectCwd?: string | null;
}

const NOOP_RELEASE = () => undefined;

function denied(reason: string): InjectionResult {
	return { allowed: false, reason, injectedCount: 0, env: {}, headers: {}, release: NOOP_RELEASE };
}

function buildInjectedMaterial(
	grant: Pick<GrantSummaryDto, "delivery" | "envKeys">,
	secret: {
		readonly apiKey?: string;
		readonly accessToken?: string;
		readonly email?: string;
		readonly extra?: Readonly<Record<string, string>>;
	},
	allowedKeysFilter?: readonly string[],
): {
	readonly env: Record<string, string>;
	readonly headers: Record<string, string>;
	readonly rawSecrets: string[];
} {
	const env: Record<string, string> = {};
	const headers: Record<string, string> = {};
	const rawSecrets: string[] = [];
	const filterSet = allowedKeysFilter ? new Set(allowedKeysFilter) : undefined;

	if (grant.delivery === "bearer") {
		const token = secret.accessToken ?? secret.apiKey;
		if (token) {
			headers.Authorization = `Bearer ${token}`;
			rawSecrets.push(token);
		}
		return { env, headers, rawSecrets };
	}
	if (grant.delivery === "header") {
		const token = secret.apiKey ?? secret.accessToken;
		if (token) {
			headers["X-API-Key"] = token;
			rawSecrets.push(token);
		}
		return { env, headers, rawSecrets };
	}

	const primary =
		grant.delivery === "email_param"
			? (secret.email ?? secret.apiKey)
			: (secret.apiKey ?? secret.accessToken);
	for (const key of grant.envKeys) {
		if (isHijackEnvKey(key)) continue;
		if (filterSet && !filterSet.has(key)) continue;
		const val =
			secret.extra?.[key] ??
			(key.endsWith("_LIBRARY_ID") || key.endsWith("_LIBRARY_TYPE") ? undefined : primary);
		if (!val) continue;
		env[key] = val;
		if (!key.endsWith("_LIBRARY_ID") && !key.endsWith("_LIBRARY_TYPE")) {
			rawSecrets.push(val);
		}
	}
	return { env, headers, rawSecrets };
}

/**
 * Controlled host secret injector:
 * - Verifies `scopeId + serverId` ownership and active Grant status (`paused_domain_drift` injects 0 secrets)
 * - Registers injected secrets with `SecretRedactor` before child process start or remote request
 */
export class SecretInjector {
	private readonly serverOwners = new Map<string, ScopedServerOwnership>();

	constructor(
		private readonly accountStore: AccountStore,
		private readonly grantService: GrantService,
		private readonly redactor?: SecretRedactor,
	) {}

	registerServerOwnership(ownership: ScopedServerOwnership): void {
		this.serverOwners.set(`${ownership.scopeId}\0${ownership.serverId}`, ownership);
	}

	unregisterScope(scopeId: string): void {
		const prefix = `${scopeId}\0`;
		for (const key of this.serverOwners.keys()) {
			if (key.startsWith(prefix)) this.serverOwners.delete(key);
		}
	}

	async resolveForMcpServer(input: {
		readonly scopeId: string;
		readonly serverId: string;
		readonly targetUrl?: string;
		readonly projectCwd?: string | null;
	}): Promise<InjectionResult> {
		const owner = this.serverOwners.get(`${input.scopeId}\0${input.serverId}`);
		if (!owner) return denied("unregistered_server_ownership");
		const projectCwd = input.projectCwd ?? owner.projectCwd ?? null;
		const grant = this.grantService.findActiveGrant({
			consumerKind: owner.consumerKind,
			consumerId: owner.consumerId,
			provider: owner.provider,
			projectCwd,
		});
		if (!grant) return denied("grant_missing_or_paused");
		if (input.targetUrl) {
			let normalizedHost: string;
			try {
				const parsed = new URL(input.targetUrl);
				if (parsed.username || parsed.password) return denied("invalid_target_url");
				if (parsed.protocol === "http:" && !isLoopbackHttpUrl(input.targetUrl, parsed)) {
					return denied("invalid_target_url");
				}
				normalizedHost = normalizeGrantDomain(parsed.origin);
			} catch {
				return denied("invalid_target_url");
			}
			if (!grant.domains.includes(normalizedHost)) {
				return denied("target_domain_not_in_grant");
			}
		}
		return this.materializeGrant(grant);
	}

	async resolveForSkillAction(input: {
		readonly consumerId: string;
		readonly provider: string;
		readonly projectCwd?: string | null;
		readonly allowedEnvKeys?: readonly string[];
	}): Promise<InjectionResult> {
		const grant = this.grantService.findActiveGrant({
			consumerKind: "plugin",
			consumerId: input.consumerId,
			provider: input.provider,
			projectCwd: input.projectCwd ?? null,
		});
		if (!grant) return denied("grant_missing_or_paused");
		return this.materializeGrant(grant, input.allowedEnvKeys);
	}

	/**
	 * Synchronously compute scoped env/header injection for an active Grant with a pre-warmed secret,
	 * verifying `targetUrl` against `grant.domains` and registering plaintext secrets with `SecretRedactor`.
	 */
	buildInjectionFromResolved(
		grant: Pick<GrantSummaryDto, "grantId" | "status" | "domains" | "delivery" | "envKeys"> & {
			readonly generation?: number;
		},
		resolved: ResolvedAccountSecret,
		options?: { readonly targetUrl?: string; readonly allowedKeysFilter?: readonly string[] },
	): InjectionResult {
		if (grant.status !== "active") return denied(grant.status);
		if (options?.targetUrl) {
			let normalizedHost: string;
			try {
				const parsed = new URL(options.targetUrl);
				if (parsed.username || parsed.password) return denied("invalid_target_url");
				if (parsed.protocol === "http:" && !isLoopbackHttpUrl(options.targetUrl, parsed)) {
					return denied("invalid_target_url");
				}
				normalizedHost = normalizeGrantDomain(parsed.origin);
			} catch {
				return denied("invalid_target_url");
			}
			if (!grant.domains.includes(normalizedHost)) {
				return denied("target_domain_not_in_grant");
			}
		}
		const { env, headers, rawSecrets } = buildInjectedMaterial(
			grant,
			resolved.secret,
			options?.allowedKeysFilter,
		);
		const unregisters = rawSecrets.map((secret, idx) =>
			this.redactor?.register(secret, `grant:${grant.grantId}:sec:${idx}`),
		);
		const injectedCount = Object.keys(env).length + Object.keys(headers).length;
		if (options?.targetUrl && injectedCount === 0) {
			for (const fn of unregisters) fn?.();
			return denied("account_secret_missing");
		}
		return {
			allowed: true,
			grantId: grant.grantId,
			generation: grant.generation,
			injectedCount,
			env,
			headers,
			release: () => {
				for (const fn of unregisters) fn?.();
			},
		};
	}

	private async materializeGrant(
		grant: StoredGrantRecord,
		allowedKeysFilter?: readonly string[],
	): Promise<InjectionResult> {
		if (grant.status !== "active") return denied(`grant_${grant.status}`);
		const resolved = await this.accountStore.resolveSecret(grant.accountId);
		if (!resolved) return denied("account_secret_missing");
		return this.buildInjectionFromResolved(grant, resolved, { allowedKeysFilter });
	}
}
