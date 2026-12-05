import { existsSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { Api, Provider } from "@earendil-works/pi-ai";
import {
	createEventBus,
	type ExtensionAPI,
	type ExtensionFactory,
	getAgentDir,
	type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { atomicWriteFile } from "../atomic-write";
import {
	type AntigravityDetectedStatus,
	createPiJiti,
	detectAntigravityStatus,
	ensureAntigravityAcpConfig,
	hasLocalCliLoginSync,
	hasProfileOAuthToken,
	resolveAntigravityPackageDir,
	resolveLocalAgyBinary,
} from "./antigravity-local";

export const ANTIGRAVITY_ACP_PROVIDER_ID = "antigravity-acp";
export const LOCAL_AGY_LOGIN_MARKER = "pi-antigravity-acp-google-login:local-agy";
const PACKAGE_MANIFEST_SPECIFIER = "pi-antigravity-acp-provider/package.json";
const DEFAULT_EXTENSION_ENTRY = "./extensions/index.ts";

interface ExtensionPackageManifest {
	pi?: {
		extensions?: unknown;
	};
}

interface AcpConnectionOptionsLike {
	cwd: string;
	command?: string;
	args?: string[];
	env?: NodeJS.ProcessEnv;
	[key: string]: unknown;
}

type AcpConnectionCtor = new (options: AcpConnectionOptionsLike) => unknown;
type AcpConnectionFactory = (options: AcpConnectionOptionsLike) => unknown;

interface LoadedAcpModules {
	registerAntigravityAcp: (pi: ExtensionAPI, connectionFactory?: AcpConnectionFactory) => void;
	AntigravityAcpConnection: AcpConnectionCtor;
}

const runtimeState = {
	activeInteractiveLogins: 0,
	loginQueue: Promise.resolve(),
	modulesPromise: undefined as Promise<LoadedAcpModules> | undefined,
};

/** Resolve the installed official `pi-antigravity-acp-provider` extension entry path on disk. */
export function resolveAntigravityAcpExtensionPath(): string {
	const require = createRequire(import.meta.url);
	const manifestPath = require.resolve(PACKAGE_MANIFEST_SPECIFIER);
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ExtensionPackageManifest;
	const declared = Array.isArray(manifest.pi?.extensions)
		? manifest.pi.extensions.find((item): item is string => typeof item === "string" && item.length > 0)
		: undefined;
	return resolve(dirname(manifestPath), declared ?? DEFAULT_EXTENSION_ENTRY);
}

function loadAntigravityAcpModules(): Promise<LoadedAcpModules> {
	runtimeState.modulesPromise ??= (async () => {
		const pkgDir = resolveAntigravityPackageDir();
		const jiti = createPiJiti();
		const [extMod, connMod] = await Promise.all([
			jiti.import(resolveAntigravityAcpExtensionPath()) as Promise<{
				registerAntigravityAcp?: LoadedAcpModules["registerAntigravityAcp"];
			}>,
			jiti.import(resolve(pkgDir, "src/acp/connection.ts")) as Promise<{
				AntigravityAcpConnection?: AcpConnectionCtor;
			}>,
		]);
		if (
			typeof extMod.registerAntigravityAcp !== "function" ||
			typeof connMod.AntigravityAcpConnection !== "function"
		) {
			throw new Error(
				"pi-antigravity-acp-provider did not export registerAntigravityAcp / AntigravityAcpConnection",
			);
		}
		return {
			registerAntigravityAcp: extMod.registerAntigravityAcp,
			AntigravityAcpConnection: connMod.AntigravityAcpConnection,
		};
	})().catch((error: unknown) => {
		runtimeState.modulesPromise = undefined;
		throw error;
	});
	return runtimeState.modulesPromise;
}

function createLocalConnectionFactory(ConnectionCtor: AcpConnectionCtor): AcpConnectionFactory {
	return (options) => {
		const agyBin = resolveLocalAgyBinary();
		const env = options.env ? { ...options.env } : undefined;
		const shouldReuseLocal =
			runtimeState.activeInteractiveLogins === 0 &&
			!hasProfileOAuthToken(getAgentDir()) &&
			hasLocalCliLoginSync();
		if (shouldReuseLocal && env) {
			delete env.GEMINI_HOME;
			delete env.AGY_ACP_FORCE_FILE_STORAGE;
		}
		if (agyBin) {
			return new ConnectionCtor({ ...options, command: agyBin, args: ["acp"], ...(env ? { env } : {}) });
		}
		return new ConnectionCtor({ ...options, ...(env ? { env } : {}) });
	};
}

const profileCredentialDir = (agentDir: string) =>
	join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp");

/**
 * 重新登录 / 切换账号前移走旧 `acp_token.json`，强制拉起全新 Google 授权；
 * 返回失败回滚：授权取消或出错且未生成新 token 时，原子恢复原登录态（0600）。
 */
async function stashProfileToken(agentDir: string): Promise<() => Promise<void>> {
	const tokenPath = join(profileCredentialDir(agentDir), "acp_token.json");
	if (!existsSync(tokenPath)) return async () => undefined;
	const backup = await readFile(tokenPath);
	await rm(tokenPath, { force: true });
	return async () => {
		if (existsSync(tokenPath)) return;
		await atomicWriteFile(tokenPath, backup, { mode: 0o600, dirMode: 0o700 });
	};
}

function localAuthSourceLabel(status: Pick<AntigravityDetectedStatus, "account">): string {
	return status.account ? `本机已登录 (${status.account})` : "本机 Antigravity 登录";
}

/** Serialize interactive Antigravity OAuth relogins so a cancelled login restores before the next stashes. */
function enqueueInteractiveLogin<T>(work: () => Promise<T>): Promise<T> {
	const next = runtimeState.loginQueue.then(work, work);
	runtimeState.loginQueue = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

/**
 * Wrap the upstream `antigravity-acp` provider so local `agy` CLI logins are automatically
 * recognized for auth check/resolve and model discovery without duplicating tokens.
 */
export function wrapAntigravityProvider<TApi extends Api>(
	provider: Provider<TApi>,
	detectStatus: () => Promise<AntigravityDetectedStatus> = () =>
		detectAntigravityStatus({ includeVersion: false }),
	agentDir: () => string = getAgentDir,
): Provider<TApi> {
	if (provider.id !== ANTIGRAVITY_ACP_PROVIDER_ID) return provider;
	const baseOAuth = provider.auth?.oauth;
	const baseApiKey = provider.auth?.apiKey;
	const baseRefresh = provider.refreshModels;

	const wrappedOAuth = baseOAuth
		? {
				...baseOAuth,
				login(interaction: Parameters<typeof baseOAuth.login>[0]) {
					return enqueueInteractiveLogin(async () => {
						const signal =
							interaction && typeof interaction === "object" && "signal" in interaction
								? (interaction as { signal?: AbortSignal }).signal
								: undefined;
						if (signal?.aborted) throw new Error("Login cancelled");
						runtimeState.activeInteractiveLogins += 1;
						try {
							const restore = await stashProfileToken(agentDir());
							try {
								return await baseOAuth.login(interaction);
							} catch (error) {
								await restore();
								throw error;
							}
						} finally {
							runtimeState.activeInteractiveLogins = Math.max(0, runtimeState.activeInteractiveLogins - 1);
						}
					});
				},
			}
		: undefined;

	const wrappedApiKey = baseApiKey
		? {
				...baseApiKey,
				async check(params: Parameters<NonNullable<typeof baseApiKey.check>>[0]) {
					const existing = baseApiKey.check ? await baseApiKey.check(params) : undefined;
					if (existing) return existing;
					const status = await detectStatus();
					if (status.authMode !== "local-cli") return undefined;
					return { type: "api_key" as const, source: localAuthSourceLabel(status) };
				},
				async resolve(params: Parameters<NonNullable<typeof baseApiKey.resolve>>[0]) {
					const existing = baseApiKey.resolve ? await baseApiKey.resolve(params) : undefined;
					if (existing) return existing;
					const status = await detectStatus();
					if (status.authMode !== "local-cli") return undefined;
					return { auth: { apiKey: LOCAL_AGY_LOGIN_MARKER }, source: localAuthSourceLabel(status) };
				},
			}
		: undefined;

	return {
		...provider,
		auth: {
			...provider.auth,
			...(wrappedOAuth ? { oauth: wrappedOAuth } : {}),
			...(wrappedApiKey ? { apiKey: wrappedApiKey } : {}),
		},
		...(baseRefresh
			? {
					async refreshModels(context) {
						if (context.allowNetwork && !context.credential && !process.env.GEMINI_API_KEY?.trim()) {
							const status = await detectStatus();
							if (status.authMode === "local-cli") {
								return baseRefresh({
									...context,
									credential: { type: "api_key", key: LOCAL_AGY_LOGIN_MARKER },
								});
							}
						}
						return baseRefresh(context);
					},
				}
			: {}),
	};
}

/**
 * Pre-register the official `pi-antigravity-acp-provider` onto the shared `ModelRuntime` so
 * Settings/Login/Models immediately expose `antigravity-acp` even before any chat session opens.
 */
export async function registerAntigravityAcpProvider(runtime: ModelRuntime): Promise<void> {
	ensureAntigravityAcpConfig(getAgentDir(), Boolean(resolveLocalAgyBinary()));
	const { registerAntigravityAcp, AntigravityAcpConnection } = await loadAntigravityAcpModules();
	const eventBus = createEventBus();
	const shim = {
		events: eventBus,
		registerProvider(first: unknown, second?: unknown) {
			if (typeof first === "string" && second && typeof second === "object") {
				runtime.registerProvider(first, second as Parameters<ModelRuntime["registerProvider"]>[1]);
				return;
			}
			if (first && typeof first === "object") {
				runtime.registerNativeProvider(wrapAntigravityProvider(first as Provider<Api>));
			}
		},
		registerTool() {
			// ModelRuntime pre-registration only needs provider definitions.
		},
		registerCommand() {
			// Commands are wired per-session by createAntigravityAcpExtensionFactory.
		},
		on() {
			// Lifecycle hooks are wired per-session by createAntigravityAcpExtensionFactory.
		},
	} as unknown as ExtensionAPI;
	registerAntigravityAcp(shim, createLocalConnectionFactory(AntigravityAcpConnection));
}

/**
 * Inline extension factory for active main & bot `AgentSession`s. Loads the official extension
 * with our local `agy acp` connection factory and forwards its wrapped provider, permission tool,
 * `/antigravity-acp` commands, and lifecycle hooks.
 */
export function createAntigravityAcpExtensionFactory(): ExtensionFactory {
	return async (pi: ExtensionAPI) => {
		ensureAntigravityAcpConfig(getAgentDir(), Boolean(resolveLocalAgyBinary()));
		const { registerAntigravityAcp, AntigravityAcpConnection } = await loadAntigravityAcpModules();
		const wrappedPi = new Proxy(pi, {
			get(target, prop, receiver) {
				if (prop === "registerProvider") {
					return (first: unknown, second?: unknown) => {
						if (typeof first === "string") {
							target.registerProvider(first, second as Parameters<ExtensionAPI["registerProvider"]>[1]);
							return;
						}
						target.registerProvider(wrapAntigravityProvider(first as Provider<Api>));
					};
				}
				const value = Reflect.get(target, prop, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		registerAntigravityAcp(wrappedPi, createLocalConnectionFactory(AntigravityAcpConnection));
	};
}

/**
 * Remove the profile-scoped Antigravity ACP credential directory on logout so switching Google
 * accounts does not reuse the previously cached `acp_token.json`.
 */
export async function clearAntigravityAcpProfileCredentials(agentDir = getAgentDir()): Promise<void> {
	await rm(profileCredentialDir(agentDir), { recursive: true, force: true });
}

export async function clearAntigravityAcpCredentialsForProvider(
	providerId: string,
	agentDir = getAgentDir(),
): Promise<void> {
	if (providerId !== ANTIGRAVITY_ACP_PROVIDER_ID) return;
	await clearAntigravityAcpProfileCredentials(agentDir);
}
