import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { AccountStore } from "../extensions/account-store";
import { isBlockedEnvKey } from "../nsh-host/handlers/settings-guards";
import { areSameProjectPathsSync } from "../project/project-path";
import type { GrantService } from "./grant-service";
import { type LsCompatCompleter, type LsCompatShimServer, startLsCompatShim } from "./ls-compat-shim";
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
	readonly completeLsPrompt?: LsCompatCompleter;
}

export interface SessionLsCompatOptions {
	readonly sessionId?: string;
	readonly completePrompt?: LsCompatCompleter;
	readonly maxConcurrent?: number;
	readonly timeoutMs?: number;
}

export interface SessionLsCompatHandle {
	readonly env: Readonly<Record<string, string>>;
	readonly shim: LsCompatShimServer;
	readonly conversationId: string;
	dispose(): Promise<void>;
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

interface ActiveSessionShimEntry {
	readonly agentKey: string;
	readonly conversationId: string;
	readonly shimPromise: Promise<LsCompatShimServer>;
	shim?: LsCompatShimServer;
	unregisterRedaction?: () => void;
}

const LS_COMPAT_SKILL_IDS = new Set(["citation_checker", "paper_finder"]);
const EMPTY_RESULT: SessionSkillEnvResult = { env: {}, injectedCount: 0, release: () => undefined };
const hostSecurityContexts = new Map<string, HostPluginSecurityContext>();
const activeSessionShims = new Map<string, ActiveSessionShimEntry>();

export function registerHostPluginSecurityContext(
	agentDir: string,
	context: HostPluginSecurityContext,
): () => void {
	const key = resolve(agentDir);
	hostSecurityContexts.set(key, context);
	return () => {
		if (hostSecurityContexts.get(key) === context) {
			hostSecurityContexts.delete(key);
			void disposeAllSessionLsCompatShims(agentDir);
		}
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

/** True only when an enabled plugin with `citation_checker`/`paper_finder` is active in `cwd`. */
export function requiresLsCompatShim(registry: PluginRegistryStore, cwd: string): boolean {
	for (const plugin of registry.read().plugins) {
		if (!isPluginEnabledInProject(registry, plugin.installId, cwd)) continue;
		const disabled = new Set(plugin.disabledSkillIds);
		if (plugin.manifest.skills.some((s) => LS_COMPAT_SKILL_IDS.has(s.id) && !disabled.has(s.id))) {
			return true;
		}
	}
	return false;
}

function makeShimEnv(shim: LsCompatShimServer, conversationId: string): Readonly<Record<string, string>> {
	return {
		ANTIGRAVITY_LS_ADDRESS: shim.address,
		ANTIGRAVITY_CSRF_TOKEN: shim.csrfToken,
		ANTIGRAVITY_CONVERSATION_ID: conversationId,
	};
}

function sessionShimKey(agentDir: string, sessionId: string): string {
	return `${resolve(agentDir)}\0${sessionId}`;
}

/** Lazily starts/attaches the per-session local `ls-compat-shim` ONLY when literature/citation/paper_finder skills are enabled. */
export async function attachSessionLsCompatShim(
	agentDir: string,
	cwd: string,
	options: SessionLsCompatOptions = {},
	overrideCtx?: Partial<HostPluginSecurityContext>,
): Promise<SessionLsCompatHandle | null> {
	const base = getHostPluginSecurityContext(agentDir);
	const registry = overrideCtx?.registry ?? base?.registry ?? new PluginRegistryStore(agentDir);
	if (!requiresLsCompatShim(registry, cwd)) return null;
	const completePrompt = options.completePrompt ?? overrideCtx?.completeLsPrompt ?? base?.completeLsPrompt;
	if (!completePrompt) return null;

	const redactor = overrideCtx?.redactor ?? base?.redactor;
	const sessionId = options.sessionId?.trim() || `ephemeral-${randomUUID()}`;
	const key = sessionShimKey(agentDir, sessionId);
	let entry = activeSessionShims.get(key);
	if (entry?.shim?.closed) {
		activeSessionShims.delete(key);
		entry.unregisterRedaction?.();
		entry = undefined;
	}
	if (!entry) {
		const created: ActiveSessionShimEntry = {
			agentKey: resolve(agentDir),
			conversationId: sessionId,
			shimPromise: startLsCompatShim({
				completePrompt: (prompt, opts) => completePrompt(prompt, { ...opts, sessionId }),
				...(options.maxConcurrent !== undefined ? { maxConcurrent: options.maxConcurrent } : {}),
				...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
			}),
		};
		activeSessionShims.set(key, created);
		entry = created;
	}
	try {
		const shim = await entry.shimPromise;
		if (activeSessionShims.get(key) !== entry) {
			await shim.close();
			return null;
		}
		entry.shim = shim;
		if (!entry.unregisterRedaction && redactor) {
			entry.unregisterRedaction = redactor.register(shim.csrfToken, `ls-compat:${sessionId}`);
		}
		return {
			env: makeShimEnv(shim, entry.conversationId),
			shim,
			conversationId: entry.conversationId,
			dispose: () => disposeSessionLsCompatShim(agentDir, sessionId),
		};
	} catch (err) {
		if (activeSessionShims.get(key) === entry) activeSessionShims.delete(key);
		throw err;
	}
}

export async function disposeSessionLsCompatShim(agentDir: string, sessionId: string): Promise<void> {
	const key = sessionShimKey(agentDir, sessionId);
	const entry = activeSessionShims.get(key);
	if (!entry) return;
	activeSessionShims.delete(key);
	entry.unregisterRedaction?.();
	const shim = entry.shim ?? (await entry.shimPromise.catch(() => undefined));
	await shim?.close();
}

export async function disposeAllSessionLsCompatShims(agentDir: string): Promise<void> {
	const agentKey = resolve(agentDir);
	const matching: string[] = [];
	for (const [key, entry] of activeSessionShims) {
		if (entry.agentKey === agentKey) matching.push(key);
	}
	await Promise.all(
		matching.map(async (key) => {
			const entry = activeSessionShims.get(key);
			if (!entry) return;
			activeSessionShims.delete(key);
			entry.unregisterRedaction?.();
			const shim = entry.shim ?? (await entry.shimPromise.catch(() => undefined));
			await shim?.close();
		}),
	);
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
	extraEnv?: Readonly<Record<string, string>>,
	extraRelease?: () => void,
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
	if (extraEnv) {
		for (const [k, v] of Object.entries(extraEnv)) {
			if (!isHijackEnvKey(k) && !isBlockedEnvKey(k)) merged[k] = v;
		}
	}
	if (extraRelease) releases.push(extraRelease);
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
 * through `SecretInjector`, plus lazy `ls-compat-shim` env vars when literature/citation skills are active.
 */
export async function resolveSessionSkillEnv(
	agentDir: string,
	cwd: string,
	overrideCtx?: Partial<HostPluginSecurityContext>,
	lsOptions?: SessionLsCompatOptions,
): Promise<SessionSkillEnvResult> {
	const base = getHostPluginSecurityContext(agentDir);
	const grantService = overrideCtx?.grantService ?? base?.grantService;
	const injector = overrideCtx?.injector ?? base?.injector;
	const registry = overrideCtx?.registry ?? base?.registry ?? new PluginRegistryStore(agentDir);
	const outcomes =
		grantService && injector
			? await Promise.all(
					collectCandidateConsumerProviders(grantService, registry, cwd).map(({ consumerId, provider }) =>
						injector.resolveForSkillAction({ consumerId, provider, projectCwd: cwd }),
					),
				)
			: [];
	const hasCompleter = Boolean(
		lsOptions?.completePrompt ?? overrideCtx?.completeLsPrompt ?? base?.completeLsPrompt,
	);
	const shimHandle = hasCompleter
		? await attachSessionLsCompatShim(agentDir, cwd, lsOptions ?? {}, overrideCtx)
		: null;
	if (outcomes.length === 0 && !shimHandle) return EMPTY_RESULT;
	const ephemeralRelease =
		shimHandle && !lsOptions?.sessionId?.trim() ? () => void shimHandle.dispose() : undefined;
	return mergeInjectionOutcomes(outcomes, shimHandle?.env, ephemeralRelease);
}

/**
 * Synchronously resolves active plugin skill env secrets for `cwd` (used by Pi's synchronous bash `spawnHook`),
 * appending any already-attached per-session `ls-compat-shim` env vars when literature skills remain enabled.
 */
export function resolveSessionSkillEnvSync(
	agentDir: string,
	cwd: string,
	overrideCtx?: Partial<HostPluginSecurityContext>,
	sessionId?: string,
): SessionSkillEnvResult {
	const base = getHostPluginSecurityContext(agentDir);
	const grantService = overrideCtx?.grantService ?? base?.grantService;
	const accountStore = overrideCtx?.accountStore ?? base?.accountStore;
	const injector = overrideCtx?.injector ?? base?.injector;
	const registry = overrideCtx?.registry ?? base?.registry ?? new PluginRegistryStore(agentDir);
	const outcomes =
		grantService && accountStore && injector
			? collectCandidateConsumerProviders(grantService, registry, cwd).map(({ consumerId, provider }) => {
					const activeGrant = grantService.findActiveGrant({
						consumerKind: "plugin",
						consumerId,
						provider,
						projectCwd: cwd,
					});
					if (!activeGrant) return undefined;
					const resolvedSecret = accountStore.resolveSecretSync(activeGrant.accountId);
					return resolvedSecret
						? injector.buildInjectionFromResolved(activeGrant, resolvedSecret)
						: undefined;
				})
			: [];
	const entry = sessionId ? activeSessionShims.get(sessionShimKey(agentDir, sessionId)) : undefined;
	const shimEnv =
		entry?.shim && !entry.shim.closed && requiresLsCompatShim(registry, cwd)
			? makeShimEnv(entry.shim, entry.conversationId)
			: undefined;
	if (outcomes.length === 0 && !shimEnv) return EMPTY_RESULT;
	return mergeInjectionOutcomes(outcomes, shimEnv);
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

/** Strips startup-hijack env vars while preserving normal developer tooling vars (`PATH`, `HOME`, `UV_*`, etc.). */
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

/** Build a sanitized child-process environment combining safe base env vars with granted skill secrets and optional `ls-compat-shim`. */
export async function buildSessionSkillChildEnv(
	agentDir: string,
	cwd: string,
	baseEnv: Readonly<Record<string, string | undefined>> = process.env,
	overrideCtx?: Partial<HostPluginSecurityContext>,
	lsOptions?: SessionLsCompatOptions,
): Promise<{
	readonly env: Record<string, string>;
	readonly injectedCount: number;
	readonly release: () => void;
}> {
	const resolved = await resolveSessionSkillEnv(agentDir, cwd, overrideCtx, lsOptions);
	return {
		env: buildSanitizedChildEnv(baseEnv, resolved.env),
		injectedCount: resolved.injectedCount,
		release: resolved.release,
	};
}
