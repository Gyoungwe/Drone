import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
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
	LEGACY_LOCAL_AGY_LOGIN_MARKER,
	LOCAL_AGY_LOGIN_MARKER,
	profileCredentialDir,
	wrapAntigravityAuthAndRefresh,
} from "./antigravity-acp-auth";
import { wrapAntigravityEventStream } from "./antigravity-acp-stream";
import {
	type AntigravityDetectedStatus,
	createPiJiti,
	detectAntigravityStatus,
	ensureAntigravityAcpConfig,
	hasProfileOAuthToken,
	resolveAntigravityPackageDir,
	resolveLocalAgyBinary,
} from "./antigravity-local";

export { ANTIGRAVITY_ACP_PROVIDER_ID, LEGACY_LOCAL_AGY_LOGIN_MARKER, LOCAL_AGY_LOGIN_MARKER };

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
		// Local `agy` Go CLI persists OAuth in `~/.gemini` + Keychain and never writes `acp_token.json`;
		// clear profile overrides whenever running the local binary without a profile token so login &
		// runtime consistently talk to the real `~/.gemini` state.
		if (agyBin && !hasProfileOAuthToken(getAgentDir()) && env) {
			delete env.GEMINI_HOME;
			delete env.AGY_ACP_FORCE_FILE_STORAGE;
		}
		if (agyBin) {
			return new ConnectionCtor({ ...options, command: agyBin, args: ["acp"], ...(env ? { env } : {}) });
		}
		return new ConnectionCtor({ ...options, ...(env ? { env } : {}) });
	};
}

/**
 * Wrap the upstream `antigravity-acp` provider so local `agy` CLI logins are automatically
 * recognized for auth check/resolve/relogin/model discovery and executor errors surface as errors.
 */
export function wrapAntigravityProvider<TApi extends Api>(
	provider: Provider<TApi>,
	detectStatus: () => Promise<AntigravityDetectedStatus> = () =>
		detectAntigravityStatus({ includeVersion: false }),
	agentDir: () => string = getAgentDir,
): Provider<TApi> {
	if (provider.id !== ANTIGRAVITY_ACP_PROVIDER_ID) return provider;
	const authAndRefresh = wrapAntigravityAuthAndRefresh(provider, detectStatus, agentDir);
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
