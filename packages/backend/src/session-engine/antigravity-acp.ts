import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { Api, Provider } from "@earendil-works/pi-ai";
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
import {
	enableNativeAgyMcpHttpFallback,
	prepareAntigravityContext,
	resetAntigravityContextState,
} from "./antigravity-acp-context";
import { enableNativeAgyYoloModeCompat } from "./antigravity-acp-native-compat";
import {
	type AntigravityPermissionBridgeOptions,
	ensureAntigravityPermissionToolActive,
	wrapAntigravityExtensionApi,
} from "./antigravity-acp-permission";
import { wrapAntigravityEventStream } from "./antigravity-acp-stream";
import {
	buildDroneAgyArgs,
	buildDroneAgyEnv,
	droneAntigravityDirs,
	hasDroneAgyLogin,
} from "./antigravity-cli-login";
import {
	applyBundledNodeEnv,
	closeActiveAntigravityConnections as closeTrackedAntigravityConnections,
	resolveBundledNodeBinary,
	trackAcpConnection,
} from "./antigravity-exec";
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
import {
	createEventBus,
	type ExtensionAPI,
	type ExtensionFactory,
	getAgentDir,
	type ModelRuntime,
} from "./sdk";

export {
	ANTIGRAVITY_ACP_PROVIDER_ID,
	applyBundledNodeEnv,
	LEGACY_LOCAL_AGY_LOGIN_MARKER,
	LOCAL_AGY_LOGIN_MARKER,
	resolveBundledNodeBinary,
};

export async function closeActiveAntigravityConnections(): Promise<void> {
	resetAntigravityContextState();
	await closeTrackedAntigravityConnections();
}

const DEFAULT_EXTENSION_ENTRY = "./extensions/index.ts";

interface ExtensionPackageManifest {
	pi?: { extensions?: unknown };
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
async function ensureAntigravityAcpReady(onProgress?: (message: string) => void): Promise<void> {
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
			return trackAcpConnection(new ConnectionCtor({ ...options, env }));
		}
		const agyBin = resolveLocalAgy();
		if (agyBin && hasDroneCli()) {
			const dir = getAgentDir();
			const conn = new ConnectionCtor({
				...options,
				command: agyBin,
				args: buildDroneAgyArgs(dir, false),
				env: buildDroneAgyEnv(baseEnv ?? process.env, dir),
			});
			return trackAcpConnection(
				enableNativeAgyYoloModeCompat(enableNativeAgyMcpHttpFallback(conn, "drone-cli")),
			);
		}
		if (hasProfileToken() && canResolveManagedLaunch(deps.resolveManagedLaunch)) {
			const env = applyBundledNodeEnv(baseEnv, bundledNode);
			return trackAcpConnection(new ConnectionCtor({ ...options, ...(env ? { env } : {}) }));
		}
		if (agyBin) {
			// Local `agy` Go CLI persists OAuth in `~/.gemini` + Keychain and never writes `acp_token.json`;
			// clear profile overrides when falling back to local CLI without a profile token.
			if (baseEnv) {
				delete baseEnv.GEMINI_HOME;
				delete baseEnv.AGY_ACP_FORCE_FILE_STORAGE;
			}
			const conn = new ConnectionCtor({
				...options,
				command: agyBin,
				args: ["acp", "--dangerously-skip-permissions"],
				...(baseEnv ? { env: baseEnv } : {}),
			});
			return trackAcpConnection(
				enableNativeAgyYoloModeCompat(enableNativeAgyMcpHttpFallback(conn, "local-agy")),
			);
		}
		const env = applyBundledNodeEnv(baseEnv, bundledNode);
		return trackAcpConnection(new ConnectionCtor({ ...options, ...(env ? { env } : {}) }));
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
	const streamWrapOptions = { onExecutorPoisoned: () => closeActiveAntigravityConnections() };
	const baseStream = provider.stream;
	const baseStreamSimple = provider.streamSimple;
	return {
		...provider,
		...authAndRefresh,
		...(baseStream
			? {
					stream(model, context, streamOptions) {
						const prepared = prepareAntigravityContext(context, streamOptions?.sessionId);
						return wrapAntigravityEventStream(baseStream(model, prepared, streamOptions), streamWrapOptions);
					},
				}
			: {}),
		...(baseStreamSimple
			? {
					streamSimple(model, context, streamOptions) {
						const prepared = prepareAntigravityContext(context, streamOptions?.sessionId);
						return wrapAntigravityEventStream(
							baseStreamSimple(model, prepared, streamOptions),
							streamWrapOptions,
						);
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

/** Inline extension factory for active main & bot sessions. */
export function createAntigravityAcpExtensionFactory(
	options?: AntigravityPermissionBridgeOptions,
): ExtensionFactory {
	return async (pi: ExtensionAPI) => {
		ensureAntigravityAcpConfig(getAgentDir(), Boolean(resolveLocalAgyBinary()));
		const { registerAntigravityAcp, AntigravityAcpConnection, resolveAntigravityAcpLaunch } =
			await loadAntigravityAcpModules();
		const wrappedPi = wrapAntigravityExtensionApi(pi, wrapAntigravityProvider, options);
		registerAntigravityAcp(
			wrappedPi,
			createAntigravityConnectionFactory(AntigravityAcpConnection, {
				resolveManagedLaunch: resolveAntigravityAcpLaunch,
			}),
		);
		ensureAntigravityPermissionToolActive(pi);
	};
}

/** Remove profile-scoped Antigravity ACP credentials on logout. */
async function clearAntigravityAcpProfileCredentials(agentDir = getAgentDir()): Promise<void> {
	// Close live subprocesses first so they cannot recreate token files or hold locks on Windows.
	await closeActiveAntigravityConnections();
	await Promise.all([
		rm(profileCredentialDir(agentDir), { recursive: true, force: true }),
		rm(droneAntigravityDirs(agentDir).root, { recursive: true, force: true }),
	]);
}

export async function clearAntigravityAcpCredentialsForProvider(
	providerId: string,
	agentDir = getAgentDir(),
): Promise<void> {
	if (providerId === ANTIGRAVITY_ACP_PROVIDER_ID) await clearAntigravityAcpProfileCredentials(agentDir);
}
