import { resolve } from "node:path";
import type { AccountStore } from "../extensions/account-store";
import { isBlockedEnvKey } from "../nsh-host/handlers/settings-guards";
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
}

export interface SessionSkillEnvResult {
	readonly env: Readonly<Record<string, string>>;
	readonly injectedCount: number;
	readonly release: () => void;
}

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

function isPluginEnabledInProject(registry: PluginRegistryStore, consumerId: string, cwd: string): boolean {
	const plugins = registry.read().plugins;
	const rec = plugins.find((p) => p.pluginKey === consumerId || p.installId === consumerId);
	if (!rec) return true;
	if (!rec.enabled) return false;
	if (rec.disabledProjects.includes(cwd)) return false;
	if (rec.scope === "project" && rec.projectCwd && rec.projectCwd !== cwd) return false;
	return true;
}

function collectCandidateConsumerProviders(
	grantService: GrantService,
	registry: PluginRegistryStore,
	cwd: string,
): Array<{ readonly consumerId: string; readonly provider: string }> {
	const { grants } = grantService.listGrants({ projectCwd: cwd });
	const seen = new Set<string>();
	const pairs: Array<{ readonly consumerId: string; readonly provider: string }> = [];
	for (const g of grants) {
		if (g.consumerKind !== "plugin") continue;
		if (g.delivery !== "env" && g.delivery !== "email_param") continue;
		if (g.status !== "active") continue;
		if (!isPluginEnabledInProject(registry, g.consumerId, cwd)) continue;
		const provider = canonicalizeProviderId(g.provider);
		const key = `${g.consumerId}\0${provider}`;
		if (seen.has(key)) continue;
		seen.add(key);
		pairs.push({ consumerId: g.consumerId, provider });
	}
	return pairs;
}

/**
 * Resolves all active plugin skill env secrets (`delivery: "env" | "email_param"`) for `cwd`
 * through `SecretInjector`, registering plaintext values in `SecretRedactor`.
 * Frozen (`paused_domain_drift`), revoked, expired, or project-disabled grants inject 0 keys.
 */
export async function resolveSessionSkillEnv(
	agentDir: string,
	cwd: string,
	overrideCtx?: Partial<HostPluginSecurityContext>,
): Promise<SessionSkillEnvResult> {
	const base = getHostPluginSecurityContext(agentDir);
	const grantService = overrideCtx?.grantService ?? base?.grantService;
	const injector = overrideCtx?.injector ?? base?.injector;
	const registry = overrideCtx?.registry ?? base?.registry ?? new PluginRegistryStore(agentDir);
	if (!grantService || !injector) {
		return { env: {}, injectedCount: 0, release: () => undefined };
	}

	const pairs = collectCandidateConsumerProviders(grantService, registry, cwd);
	const merged: Record<string, string> = {};
	const releases: Array<() => void> = [];

	for (const { consumerId, provider } of pairs) {
		const res = await injector.resolveForSkillAction({ consumerId, provider, projectCwd: cwd });
		if (!res.allowed) continue;
		releases.push(res.release);
		for (const [k, v] of Object.entries(res.env)) {
			if (isHijackEnvKey(k) || isBlockedEnvKey(k)) continue;
			merged[k] = v;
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
 * Synchronously resolves active plugin skill env secrets for `cwd` (used by Pi's synchronous bash `spawnHook`).
 * Enforces strict isolation via `GrantService.findActiveGrant` and `SecretInjector.buildInjectionFromResolved`.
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
	const registry = overrideCtx?.registry ?? base?.registry ?? new PluginRegistryStore(agentDir);
	if (!grantService || !accountStore || !injector) {
		return { env: {}, injectedCount: 0, release: () => undefined };
	}

	const pairs = collectCandidateConsumerProviders(grantService, registry, cwd);
	const merged: Record<string, string> = {};
	const releases: Array<() => void> = [];

	for (const { consumerId, provider } of pairs) {
		const activeGrant = grantService.findActiveGrant({
			consumerKind: "plugin",
			consumerId,
			provider,
			projectCwd: cwd,
		});
		if (!activeGrant) continue;
		const resolvedSecret = accountStore.resolveSecretSync(activeGrant.accountId);
		if (!resolvedSecret) continue;
		const res = injector.buildInjectionFromResolved(activeGrant, resolvedSecret);
		if (!res.allowed) continue;
		releases.push(res.release);
		for (const [k, v] of Object.entries(res.env)) {
			if (isHijackEnvKey(k) || isBlockedEnvKey(k)) continue;
			merged[k] = v;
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
