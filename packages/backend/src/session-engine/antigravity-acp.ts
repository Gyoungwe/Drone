import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import type { Api, Provider } from "@earendil-works/pi-ai";
import {
	createEventBus,
	type ExtensionAPI,
	type ExtensionFactory,
	getAgentDir,
	type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import {
	ANTIGRAVITY_ACP_PROVIDER_ID,
	type AntigravityAuthWrapOptions,
	applyAntigravityInteractiveLoginEnv,
	isAntigravityInteractiveLoginActive,
	LEGACY_LOCAL_AGY_LOGIN_MARKER,
	LOCAL_AGY_LOGIN_MARKER,
	profileCredentialDir,
	wrapAntigravityAuthAndRefresh,
} from "./antigravity-acp-auth";
import { wrapAntigravityEventStream } from "./antigravity-acp-stream";
import { buildDroneAgyArgs, buildDroneAgyEnv, hasDroneAgyLogin } from "./antigravity-cli-login";
import {
	type AntigravityDetectedStatus,
	createPiJiti,
	detectAntigravityStatus,
	ensureAntigravityAcpConfig,
	hasProfileOAuthToken,
	preferUnpackedAsarPath,
	resolveAntigravityPackageDir,
	resolveLocalAgyBinary,
} from "./antigravity-local";

export { ANTIGRAVITY_ACP_PROVIDER_ID, LEGACY_LOCAL_AGY_LOGIN_MARKER, LOCAL_AGY_LOGIN_MARKER };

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

export interface AntigravityAcpLaunchInfo {
	command: string;
	args: string[];
	source: string;
}

interface LoadedAcpModules {
	registerAntigravityAcp: (pi: ExtensionAPI, connectionFactory?: AcpConnectionFactory) => void;
	AntigravityAcpConnection: AcpConnectionCtor;
	ensureAntigravityAcpReady: (onProgress?: (message: string) => void) => Promise<void>;
	resolveAntigravityAcpLaunch: () => AntigravityAcpLaunchInfo;
}

export interface AntigravityConnectionFactoryDeps {
	resolveLocalAgy?: () => string | null;
	hasProfileToken?: () => boolean;
	hasDroneCliLogin?: () => boolean;
	isInteractiveLogin?: () => boolean;
	applyInteractiveLoginEnv?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
	resolveManagedLaunch?: () => AntigravityAcpLaunchInfo;
	resolveBundledNode?: () => string | null;
}

interface ClosableAcpConnection {
	close?: () => Promise<void> | void;
}

const activeAcpConnections = new Set<ClosableAcpConnection>();

export function resolveBundledNodeBinary(
	resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
	platform: NodeJS.Platform = process.platform,
): string | null {
	if (!resourcesPath) return null;
	const candidate = join(resourcesPath, "plugin-runtime", platform === "win32" ? "node.exe" : "node");
	try {
		accessSync(candidate, constants.X_OK);
		return statSync(candidate).isFile() ? candidate : null;
	} catch {
		return null;
	}
}

export function applyBundledNodeEnv(
	env: NodeJS.ProcessEnv | undefined,
	bundledNode: string | null,
): NodeJS.ProcessEnv | undefined {
	if (!bundledNode) return env;
	const next: NodeJS.ProcessEnv = { ...(env ?? process.env) };
	if (!next.NODE) next.NODE = bundledNode;
	const nodeDir = dirname(bundledNode);
	const currentPath = next.PATH ?? next.Path ?? "";
	const entries = currentPath.split(delimiter).filter(Boolean);
	if (!entries.includes(nodeDir)) {
		next.PATH = currentPath ? `${currentPath}${delimiter}${nodeDir}` : nodeDir;
	}
	return next;
}

function trackConnection<T>(conn: T): T {
	const closable = conn as ClosableAcpConnection;
	activeAcpConnections.add(closable);
	if (typeof closable.close === "function") {
		const originalClose = closable.close.bind(closable);
		closable.close = () => {
			activeAcpConnections.delete(closable);
			return originalClose();
		};
	}
	return conn;
}

/** Close all live Antigravity ACP connections after relogin or credential removal so the next turn reconnects cleanly. */
export async function closeActiveAntigravityConnections(): Promise<void> {
	const snapshot = [...activeAcpConnections];
	activeAcpConnections.clear();
	await Promise.allSettled(snapshot.map((conn) => Promise.resolve(conn.close?.())));
}

const runtimeState = {
	modulesPromise: undefined as Promise<LoadedAcpModules> | undefined,
};

/** Resolve the installed official `pi-antigravity-acp-provider` extension entry path on disk. */
export function resolveAntigravityAcpExtensionPath(): string {
	const pkgDir = resolveAntigravityPackageDir();
	const manifestPath = resolve(pkgDir, "package.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ExtensionPackageManifest;
	const declared = Array.isArray(manifest.pi?.extensions)
		? manifest.pi.extensions.find((item): item is string => typeof item === "string" && item.length > 0)
		: undefined;
	return preferUnpackedAsarPath(resolve(pkgDir, declared ?? DEFAULT_EXTENSION_ENTRY));
}

function loadAntigravityAcpModules(): Promise<LoadedAcpModules> {
	runtimeState.modulesPromise ??= (async () => {
		const pkgDir = resolveAntigravityPackageDir();
		const jiti = createPiJiti();
		const [extMod, connMod, setupMod, launchMod] = await Promise.all([
			jiti.import(resolveAntigravityAcpExtensionPath()) as Promise<{
				registerAntigravityAcp?: LoadedAcpModules["registerAntigravityAcp"];
			}>,
			jiti.import(resolve(pkgDir, "src/acp/connection.ts")) as Promise<{
				AntigravityAcpConnection?: AcpConnectionCtor;
			}>,
			jiti.import(resolve(pkgDir, "src/acp/setup.ts")) as Promise<{
				ensureAntigravityAcpReady?: LoadedAcpModules["ensureAntigravityAcpReady"];
			}>,
			jiti.import(resolve(pkgDir, "src/acp/antigravity.ts")) as Promise<{
				resolveAntigravityAcpLaunch?: LoadedAcpModules["resolveAntigravityAcpLaunch"];
			}>,
		]);
		if (
			typeof extMod.registerAntigravityAcp !== "function" ||
			typeof connMod.AntigravityAcpConnection !== "function" ||
			typeof setupMod.ensureAntigravityAcpReady !== "function" ||
			typeof launchMod.resolveAntigravityAcpLaunch !== "function"
		) {
			throw new Error("pi-antigravity-acp-provider did not export required ACP runtime/setup/launch symbols");
		}
		return {
			registerAntigravityAcp: extMod.registerAntigravityAcp,
			AntigravityAcpConnection: connMod.AntigravityAcpConnection,
			ensureAntigravityAcpReady: setupMod.ensureAntigravityAcpReady,
			resolveAntigravityAcpLaunch: launchMod.resolveAntigravityAcpLaunch,
		};
	})().catch((error: unknown) => {
		runtimeState.modulesPromise = undefined;
		throw error;
	});
	return runtimeState.modulesPromise;
}

/** Ensure the verified standalone `agy_acp_server.par` runtime is installed and ready. */
export async function ensureAntigravityAcpReady(onProgress?: (message: string) => void): Promise<void> {
	const { ensureAntigravityAcpReady: ensureReady } = await loadAntigravityAcpModules();
	await ensureReady(onProgress);
}

function canResolveManagedLaunch(resolveLaunch?: () => AntigravityAcpLaunchInfo): boolean {
	if (!resolveLaunch) return false;
	try {
		resolveLaunch();
		return true;
	} catch {
		return false;
	}
}

/**
 * Route ACP connections following Pi community semantics:
 * - Interactive OAuth login/relogin OR profiles with an isolated `acp_token.json` use the official
 *   standalone `agy_acp_server.par` with `GEMINI_HOME` + `AGY_ACP_FORCE_FILE_STORAGE="1"` preserved.
 * - Profiles without `acp_token.json` outside interactive login fall back to local `agy acp` when
 *   installed for zero-config compatibility.
 */
export function createAntigravityConnectionFactory(
	ConnectionCtor: AcpConnectionCtor,
	deps: AntigravityConnectionFactoryDeps = {},
): AcpConnectionFactory {
	const resolveLocalAgy = deps.resolveLocalAgy ?? (() => resolveLocalAgyBinary());
	const hasProfileToken = deps.hasProfileToken ?? (() => hasProfileOAuthToken(getAgentDir()));
	const hasDroneCli = deps.hasDroneCliLogin ?? (() => hasDroneAgyLogin(getAgentDir()));
	const isInteractiveLogin = deps.isInteractiveLogin ?? isAntigravityInteractiveLoginActive;
	const applyInteractiveEnv = deps.applyInteractiveLoginEnv ?? applyAntigravityInteractiveLoginEnv;
	const resolveBundledNode = deps.resolveBundledNode ?? (() => resolveBundledNodeBinary());

	return (options) => {
		const interactive = isInteractiveLogin();
		const bundledNode = resolveBundledNode();
		const baseEnv = options.env ? { ...options.env } : undefined;
		if (interactive) {
			const env = applyBundledNodeEnv(applyInteractiveEnv(baseEnv ?? { ...process.env }), bundledNode);
			return trackConnection(new ConnectionCtor({ ...options, env }));
		}
		const agyBin = resolveLocalAgy();
		if (agyBin && hasDroneCli()) {
			const dir = getAgentDir();
			return trackConnection(
				new ConnectionCtor({
					...options,
					command: agyBin,
					args: buildDroneAgyArgs(dir, false),
					env: buildDroneAgyEnv(baseEnv ?? process.env, dir),
				}),
			);
		}
		if (hasProfileToken() && canResolveManagedLaunch(deps.resolveManagedLaunch)) {
			const env = applyBundledNodeEnv(baseEnv, bundledNode);
			return trackConnection(new ConnectionCtor({ ...options, ...(env ? { env } : {}) }));
		}
		if (agyBin) {
			// Local `agy` Go CLI persists OAuth in `~/.gemini` + Keychain and never writes `acp_token.json`;
			// clear profile overrides when falling back to local CLI without a profile token.
			if (baseEnv) {
				delete baseEnv.GEMINI_HOME;
				delete baseEnv.AGY_ACP_FORCE_FILE_STORAGE;
			}
			return trackConnection(
				new ConnectionCtor({
					...options,
					command: agyBin,
					args: ["acp"],
					...(baseEnv ? { env: baseEnv } : {}),
				}),
			);
		}
		const env = applyBundledNodeEnv(baseEnv, bundledNode);
		return trackConnection(new ConnectionCtor({ ...options, ...(env ? { env } : {}) }));
	};
}

/**
 * Wrap the upstream `antigravity-acp` provider so interactive login uses official `agy_acp_server.par`,
 * local `agy` CLI logins remain recognized when no profile token exists, and stream errors surface cleanly.
 */
export function wrapAntigravityProvider<TApi extends Api>(
	provider: Provider<TApi>,
	detectStatus: () => Promise<AntigravityDetectedStatus> = () =>
		detectAntigravityStatus({ includeVersion: false }),
	agentDir: () => string = getAgentDir,
	options: AntigravityAuthWrapOptions = {},
): Provider<TApi> {
	if (provider.id !== ANTIGRAVITY_ACP_PROVIDER_ID) return provider;
	const authAndRefresh = wrapAntigravityAuthAndRefresh(provider, detectStatus, agentDir, {
		ensureReady: ensureAntigravityAcpReady,
		resolveLocalAgy: () => resolveLocalAgyBinary(),
		onCredentialsChanged: () => closeActiveAntigravityConnections(),
		...options,
	});
	const baseStream = provider.stream;
	const baseStreamSimple = provider.streamSimple;
	return {
		...provider,
		...authAndRefresh,
		...(baseStream
			? {
					stream(model, context, options) {
						return wrapAntigravityEventStream(baseStream(model, context, options));
					},
				}
			: {}),
		...(baseStreamSimple
			? {
					streamSimple(model, context, options) {
						return wrapAntigravityEventStream(baseStreamSimple(model, context, options));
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
	const { registerAntigravityAcp, AntigravityAcpConnection, resolveAntigravityAcpLaunch } =
		await loadAntigravityAcpModules();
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
	registerAntigravityAcp(
		shim,
		createAntigravityConnectionFactory(AntigravityAcpConnection, {
			resolveManagedLaunch: resolveAntigravityAcpLaunch,
		}),
	);
}

/**
 * Inline extension factory for active main & bot `AgentSession`s. Loads the official extension
 * with our profile-aware ACP connection factory and forwards its wrapped provider, permission tool,
 * `/antigravity-acp` commands, and lifecycle hooks.
 */
export function createAntigravityAcpExtensionFactory(): ExtensionFactory {
	return async (pi: ExtensionAPI) => {
		ensureAntigravityAcpConfig(getAgentDir(), Boolean(resolveLocalAgyBinary()));
		const { registerAntigravityAcp, AntigravityAcpConnection, resolveAntigravityAcpLaunch } =
			await loadAntigravityAcpModules();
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
		registerAntigravityAcp(
			wrappedPi,
			createAntigravityConnectionFactory(AntigravityAcpConnection, {
				resolveManagedLaunch: resolveAntigravityAcpLaunch,
			}),
		);
	};
}

/**
 * Remove the profile-scoped Antigravity ACP credential directory on logout so switching Google
 * accounts does not reuse the previously cached `acp_token.json`.
 */
export async function clearAntigravityAcpProfileCredentials(agentDir = getAgentDir()): Promise<void> {
	await rm(profileCredentialDir(agentDir), { recursive: true, force: true });
	await closeActiveAntigravityConnections();
}

export async function clearAntigravityAcpCredentialsForProvider(
	providerId: string,
	agentDir = getAgentDir(),
): Promise<void> {
	if (providerId !== ANTIGRAVITY_ACP_PROVIDER_ID) return;
	await clearAntigravityAcpProfileCredentials(agentDir);
}
