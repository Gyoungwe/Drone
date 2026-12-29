import { resolve } from "node:path";
import type { AccountStore } from "../extensions/account-store";
import { isBlockedEnvKey } from "../nsh-host/handlers/settings-guards";
import { areSameProjectPathsSync } from "../project/project-path";
import type { GrantService } from "./grant-service";
import { canonicalizeProviderId } from "./provider-registry";
import { PluginRegistryStore } from "./registry";
import { buildSanitizedChildEnv, isHijackEnvKey, type SecretInjector } from "./secret-injector";
import type { SecretRedactor } from "./stream-redactor";

export interface HostPluginSecurityContext {
	readonly accountStore: AccountStore;
	readonly grantService: GrantService;
	readonly injector: SecretInjector;
	readonly redactor: SecretRedactor;
	readonly registry: PluginRegistryStore;
	readonly warmAccount?: (accountId: string) => Promise<void>;
	readonly disposeMcpServer?: (serverId: string) => Promise<void>;
	readonly reloadMcpSessions?: (cwd?: string) => Promise<unknown>;
	readonly emitAccountsChanged?: (payload: {
		readonly scope: "global" | "project";
		readonly revision: number;
		readonly provider?: string;
		readonly accountId?: string;
		readonly grantId?: string;
		readonly status?: "active" | "revoked";
	}) => void;
}

export interface SessionSkillEnvResult {
	readonly env: Readonly<Record<string, string>>;
	readonly injectedCount: number;
	readonly release: () => void;
}

interface ConsumerProviderPair {
	readonly consumerId: string;
	readonly provider: string;
}

const EMPTY_RESULT: SessionSkillEnvResult = { env: {}, injectedCount: 0, release: () => undefined };
const hostSecurityContexts = new Map<string, HostPluginSecurityContext>();

export function registerHostPluginSecurityContext(
	agentDir: string,
	context: HostPluginSecurityContext,
): () => void {
	const key = resolve(agentDir);
	hostSecurityContexts.set(key, context);
	return () => {
		if (hostSecurityContexts.get(key) === context) hostSecurityContexts.delete(key);
	};
}

export function getHostPluginSecurityContext(agentDir: string): HostPluginSecurityContext | undefined {
	return hostSecurityContexts.get(resolve(agentDir));
}

export function isPluginEnabledInProject(
	registry: PluginRegistryStore,
	consumerId: string,
	cwd: string,
): boolean {
	const plugins = registry.read().plugins;
	const byId = plugins.find((p) => p.installId === consumerId);
	const evalRecord = (rec: (typeof plugins)[number]) => {
		if (!rec.enabled || rec.disabledProjects.some((p) => areSameProjectPathsSync(p, cwd))) return false;
		return rec.scope !== "project" || Boolean(rec.projectCwd && areSameProjectPathsSync(rec.projectCwd, cwd));
	};
	if (byId) return evalRecord(byId);
	const byKey = plugins.filter((p) => p.pluginKey === consumerId);
	if (byKey.length === 0) return false;
	const projMatch = byKey.find(
		(p) => p.scope === "project" && p.projectCwd && areSameProjectPathsSync(p.projectCwd, cwd),
	);
	if (projMatch) return evalRecord(projMatch);
	const globalRec = byKey.find((p) => p.scope === "global");
	return globalRec ? evalRecord(globalRec) : false;
}

function collectCandidateConsumerProviders(
	grantService: GrantService,
	registry: PluginRegistryStore,
	cwd: string,
): ConsumerProviderPair[] {
	const { grants } = grantService.listGrants({ projectCwd: cwd });
	const seen = new Set<string>();
	const pairs: ConsumerProviderPair[] = [];
	for (const g of grants) {
		if (g.consumerKind !== "plugin" || g.status !== "active") continue;
		if (g.delivery !== "env" && g.delivery !== "email_param") continue;
		if (!isPluginEnabledInProject(registry, g.consumerId, cwd)) continue;
		const provider = canonicalizeProviderId(g.provider);
		const key = `${g.consumerId}\0${provider}`;
		if (seen.has(key)) continue;
		seen.add(key);
		pairs.push({ consumerId: g.consumerId, provider });
	}
	return pairs;
}

interface EnvInjectionOutcome {
	readonly allowed: boolean;
	readonly env: Readonly<Record<string, string>>;
	readonly release: () => void;
}

function mergeInjectionOutcomes(
	outcomes: readonly (EnvInjectionOutcome | undefined)[],
): SessionSkillEnvResult {
	const merged: Record<string, string> = {};
	const releases: Array<() => void> = [];
	for (const res of outcomes) {
		if (!res?.allowed) continue;
		releases.push(res.release);
		for (const [k, v] of Object.entries(res.env)) {
			if (!isHijackEnvKey(k) && !isBlockedEnvKey(k)) merged[k] = v;
		}
	}
	return {
		env: merged,
		injectedCount: Object.keys(merged).length,
		release: () => {
			for (const fn of releases) fn();
		},
	};
}

/**
 * Resolves all active plugin skill env secrets (`delivery: "env" | "email_param"`) for `cwd`
 * through `SecretInjector`, registering plaintext values in `SecretRedactor`.
 */
export async function resolveSessionSkillEnv(
	agentDir: string,
	cwd: string,
	overrideCtx?: Partial<HostPluginSecurityContext>,
): Promise<SessionSkillEnvResult> {
	const base = getHostPluginSecurityContext(agentDir);
	const grantService = overrideCtx?.grantService ?? base?.grantService;
	const injector = overrideCtx?.injector ?? base?.injector;
	if (!grantService || !injector) return EMPTY_RESULT;
	const registry = overrideCtx?.registry ?? base?.registry ?? new PluginRegistryStore(agentDir);
	const pairs = collectCandidateConsumerProviders(grantService, registry, cwd);
	const outcomes = await Promise.all(
		pairs.map(({ consumerId, provider }) =>
			injector.resolveForSkillAction({ consumerId, provider, projectCwd: cwd }),
		),
	);
	return mergeInjectionOutcomes(outcomes);
}

/**
 * Synchronously resolves active plugin skill env secrets for `cwd` (used by Pi's synchronous bash `spawnHook`).
 */
export function resolveSessionSkillEnvSync(
	agentDir: string,
	cwd: string,
	overrideCtx?: Partial<HostPluginSecurityContext>,
): SessionSkillEnvResult {
	const base = getHostPluginSecurityContext(agentDir);
	const grantService = overrideCtx?.grantService ?? base?.grantService;
	const accountStore = overrideCtx?.accountStore ?? base?.accountStore;
	const injector = overrideCtx?.injector ?? base?.injector;
	if (!grantService || !accountStore || !injector) return EMPTY_RESULT;
	const registry = overrideCtx?.registry ?? base?.registry ?? new PluginRegistryStore(agentDir);
	const pairs = collectCandidateConsumerProviders(grantService, registry, cwd);
	const outcomes = pairs.map(({ consumerId, provider }) => {
		const activeGrant = grantService.findActiveGrant({
			consumerKind: "plugin",
			consumerId,
			provider,
			projectCwd: cwd,
		});
		if (!activeGrant) return undefined;
		const resolvedSecret = accountStore.resolveSecretSync(activeGrant.accountId);
		return resolvedSecret ? injector.buildInjectionFromResolved(activeGrant, resolvedSecret) : undefined;
	});
	return mergeInjectionOutcomes(outcomes);
}

const PRESERVED_TOOLING_ENV_KEYS = new Set([
	"PATH",
	"PATHEXT",
	"HOME",
	"USERPROFILE",
	"VIRTUAL_ENV",
	"COMSPEC",
	"SYSTEMROOT",
	"WINDIR",
]);

/**
 * Strips startup-hijack env vars (`NODE_OPTIONS`, `PYTHONSTARTUP`, `BASH_ENV`, `ENV`, `LD_*`, `DYLD_*`, ...)
 * while explicitly preserving normal developer tooling vars (`PATH`, `HOME`, `UV_*`, `VIRTUAL_ENV`, etc.).
 */
export function stripHijackEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(env)) {
		if (v === undefined) continue;
		const upper = k.toUpperCase();
		if (PRESERVED_TOOLING_ENV_KEYS.has(upper) || upper.startsWith("UV_")) {
			out[k] = v;
			continue;
		}
		if (isHijackEnvKey(k)) continue;
		out[k] = v;
	}
	return out;
}

/** Build a sanitized child-process environment combining safe base env vars with granted skill secrets. */
export async function buildSessionSkillChildEnv(
	agentDir: string,
	cwd: string,
	baseEnv: Readonly<Record<string, string | undefined>> = process.env,
	overrideCtx?: Partial<HostPluginSecurityContext>,
): Promise<{
	readonly env: Record<string, string>;
	readonly injectedCount: number;
	readonly release: () => void;
}> {
	const resolved = await resolveSessionSkillEnv(agentDir, cwd, overrideCtx);
	return {
		env: buildSanitizedChildEnv(baseEnv, resolved.env),
		injectedCount: resolved.injectedCount,
		release: resolved.release,
	};
}
