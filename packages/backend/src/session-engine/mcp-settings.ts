import { createRequire } from "node:module";
import { join } from "node:path";
import { REDACTED, redactSecrets } from "@gyoungwe/drone-contracts";
import { ensureBuiltinMcpEnabled, readMcpConfigReadOnly } from "./mcp-config";
import {
	clearMcpOAuthCredentialsSync,
	type McpJsonTarget,
	removeMcpServerInJsonSync,
	toggleMcpServerInJsonSync,
} from "./mcp-json-store";
import type { McpServerEntry, ModelRuntime } from "./sdk";

// Same installed Pi 1.10 managers as builtin:mcp. No session/cwd trust is implied by Settings.
const pi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const MCP_TOOLS_TIMEOUT_MS = 15_000;
type Entry = McpServerEntry;
interface McpOAuthSettings {
	callbackPort?: number;
	callbackUrl?: string;
	clientRegistration?: string;
}
interface Connection {
	oauthUrl?: string;
	oauthSettings(): McpOAuthSettings;
	getClient(): Promise<unknown>;
	tools: { name: string; description?: string }[];
	close(): Promise<void>;
}
interface Credentials {
	tokens(name: string, url: string): unknown;
	forServer(name: string, url: string): unknown;
}
interface PiMcpOAuthModule {
	startMcpSignIn(
		options: Record<string, unknown>,
	): Promise<
		| { kind: "authorized" }
		| { kind: "redirect"; authorizationUrl: string; redirectUrl: string; state: string; scope?: string }
	>;
	completeMcpSignIn(options: Record<string, unknown>): Promise<void>;
	responseFromRedirectUrl(
		input: string,
		authorization: { redirectUrl: string; state: string },
	): { code: string; state: string; iss?: string };
}
const config: { getMcpToolExposure(config: Entry["config"], name: string): string } = pi(
	"./extensions/mcp/config.js",
);
const authStorage: { FileAuthStorageBackend: new (path: string) => unknown } = pi("./core/auth-storage.js");
const runtime: {
	McpServerConnection: new (options: {
		entry: Entry;
		cwd: string;
		createTransport: unknown;
		credentials: Credentials;
		providerToken?: (provider: string) => Promise<string | undefined>;
		onTools: () => void;
	}) => Connection;
	McpOAuthCredentialStore: new (backend?: unknown, lockDir?: string) => Credentials;
	createDefaultTransport: unknown;
	signInMcpServer(options: {
		serverUrl: string;
		settings: unknown;
		store: unknown;
		signal: AbortSignal;
		prompt: {
			showAuthorizationUrl(url: URL): void;
			promptForRedirectUrl(signal: AbortSignal): Promise<string | undefined>;
		};
	}): Promise<void>;
} = pi("./extensions/mcp/runtime.js");
const piConfig: { APP_NAME?: string } = pi("./config.js");

const loadPiMcpOAuth = (): Promise<PiMcpOAuthModule> =>
	import("@earendil-works/pi-mcp/oauth") as unknown as Promise<PiMcpOAuthModule>;

const createCredentialStore = (agentDir: string): Credentials =>
	new runtime.McpOAuthCredentialStore(
		new authStorage.FileAuthStorageBackend(join(agentDir, "mcp-auth.json")),
		agentDir,
	);

/** Project view for Settings MCP reads/actions; without it only global `mcp.json` is visible. */
export interface McpSettingsScope {
	readonly cwd: string;
	readonly projectTrusted: boolean;
	readonly providerToken?: (provider: string) => Promise<string | undefined>;
}

/** Session runtime provider token lookup (`ModelRegistry.getApiKeyForProvider`); never returned to callers. */
export function runtimeProviderToken(
	getRuntime: () => Promise<Pick<ModelRuntime, "getAuth">>,
): (provider: string) => Promise<string | undefined> {
	return async (provider) => {
		try {
			return (await (await getRuntime()).getAuth(provider))?.auth.apiKey;
		} catch {
			return undefined;
		}
	};
}

/** Scrub any provider tokens resolved during an MCP call before errors reach callers or logs. */
export function sanitizeMcpError(
	err: unknown,
	secrets?: Iterable<string>,
	fallback = "MCP request failed",
): Error {
	const raw = err instanceof Error ? err.message : String(err);
	let redacted = redactSecrets(raw, undefined, REDACTED, { highEntropy: false }).replaceAll(
		/\b(code|state)=([^&\s"']+)/giu,
		`$1=${REDACTED}`,
	);
	for (const secret of secrets ?? []) {
		if (secret && secret.length >= 4) redacted = redacted.replaceAll(secret, REDACTED);
	}
	redacted = redacted.trim();
	return Error(redacted ? redacted.slice(0, 240) : fallback);
}

function trackProviderToken(lookup: McpSettingsScope["providerToken"], seen: Set<string>) {
	if (!lookup) return undefined;
	return async (provider: string) => {
		const token = await lookup(provider);
		if (typeof token === "string" && token.length >= 4) seen.add(token);
		return token;
	};
}

/** Options for a Settings test connection, matching the session runtime (cwd, provider token). */
export function mcpConnectionOptions<C>(
	agentDir: string,
	entry: Entry,
	credentials: C,
	scope?: McpSettingsScope,
) {
	return {
		entry,
		cwd: scope?.cwd ?? agentDir,
		credentials,
		createTransport: runtime.createDefaultTransport,
		...(scope?.providerToken ? { providerToken: scope.providerToken } : {}),
		onTools: () => undefined,
	};
}

function resolveOAuthUrl(entryConfig: Entry["config"]): string | undefined {
	if (!("url" in entryConfig) || typeof entryConfig.url !== "string" || !entryConfig.url.trim()) {
		return undefined;
	}
	const cfg = entryConfig as { url: string; auth?: unknown; headers?: Record<string, unknown> };
	if (cfg.auth) return undefined;
	if (cfg.headers && typeof cfg.headers === "object") {
		const hasAuthHeader = Object.keys(cfg.headers).some((k) => k.toLowerCase() === "authorization");
		if (hasAuthHeader) return undefined;
	}
	return cfg.url;
}

function toggleTarget(
	entry: Entry,
	agentDir: string,
	scope?: McpSettingsScope,
): { target: McpJsonTarget; override: boolean } {
	if (entry.override && scope) {
		return {
			target: { scope: "project", agentDir, cwd: scope.cwd, projectTrusted: scope.projectTrusted },
			override: true,
		};
	}
	if (entry.scope === "project" && scope) {
		return {
			target: { scope: "project", agentDir, cwd: scope.cwd, projectTrusted: scope.projectTrusted },
			override: false,
		};
	}
	return { target: { scope: "global", agentDir }, override: false };
}

function mcpCatalog(agentDir: string, scope?: McpSettingsScope) {
	const cwd = scope?.cwd ?? agentDir;
	// Pure read-only load for both global and project views (never writes on read).
	const readConfig = () => readMcpConfigReadOnly(agentDir, cwd, scope?.projectTrusted ?? false);
	const list = () => readConfig().servers;
	const find = (id: unknown) => {
		const entry = list().find((s) => s.name === id);
		if (!entry) throw Error("Unknown MCP server");
		return entry;
	};
	const connect = (
		entry: Entry,
		credentials = createCredentialStore(agentDir),
		trackedSecrets?: Set<string>,
	) => {
		const connectScope =
			scope && trackedSecrets
				? { ...scope, providerToken: trackProviderToken(scope.providerToken, trackedSecrets) }
				: scope;
		return new runtime.McpServerConnection(mcpConnectionOptions(agentDir, entry, credentials, connectScope));
	};
	return {
		readConfig,
		list,
		remove(id: unknown, options?: { scope?: "global" | "project" }): { scope: "global" | "project" } {
			const current = find(id);
			const isProjectTarget =
				options?.scope === "project" ||
				(options?.scope === undefined && scope?.projectTrusted === true && current.scope === "project");
			if (options?.scope === "project" && !scope?.projectTrusted) {
				throw Error("Project must be trusted to remove project MCP servers");
			}
			if (!isProjectTarget && (current.scope === "project" || current.override)) {
				throw Error("Project MCP servers are edited in .pi/mcp.json");
			}
			const target: McpJsonTarget = isProjectTarget
				? { scope: "project", agentDir, cwd, projectTrusted: Boolean(scope?.projectTrusted) }
				: { scope: "global", agentDir };
			const { removed } = removeMcpServerInJsonSync(target, current.name);
			if (!removed) throw Error("Server removal failed");
			const serverUrl =
				"url" in current.config && typeof current.config.url === "string" ? current.config.url : undefined;
			clearMcpOAuthCredentialsSync(agentDir, current.name, serverUrl);
			return { scope: isProjectTarget ? "project" : "global" };
		},
		toggle(id: unknown, enabled: boolean) {
			const current = find(id);
			const { target, override } = toggleTarget(current, agentDir, scope);
			toggleMcpServerInJsonSync(target, current.name, enabled, { override });
			if (enabled) ensureBuiltinMcpEnabled(agentDir, scope?.projectTrusted ? scope.cwd : undefined);
			const entry = find(current.name);
			if ((entry.config.enabled !== false) !== enabled) throw Error("Server update failed");
			return entry;
		},
		find,
		connect,
	};
}

function assertSafeAuthorizationUrl(rawUrl: string): string {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw Error("Invalid authorization URL");
	}
	const local = parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
	if (!local && parsed.protocol !== "https:") throw Error("Invalid authorization URL");
	return parsed.href;
}

async function runMcpSignIn(params: {
	serverUrl: string;
	store: unknown;
	rawSettings: McpOAuthSettings;
	signal: AbortSignal;
	open: (url: string) => Promise<void>;
	prompt: (signal: AbortSignal) => Promise<string | undefined>;
	ctrl: AbortController;
	options?: { redirectUri?: string; manualOnly?: boolean };
}): Promise<void> {
	const { serverUrl, store, rawSettings, signal, open, prompt, ctrl, options } = params;
	const hasExplicitCallback = Boolean(
		rawSettings.callbackUrl ||
			rawSettings.callbackPort !== undefined ||
			rawSettings.clientRegistration === "cimd",
	);
	if (hasExplicitCallback && !options?.manualOnly) {
		await runtime.signInMcpServer({
			serverUrl,
			store,
			settings: rawSettings,
			signal,
			prompt: {
				showAuthorizationUrl(url) {
					void open(url.href).catch(() => ctrl.abort());
				},
				promptForRedirectUrl: prompt,
			},
		});
		return;
	}
	const oauth = await loadPiMcpOAuth();
	const redirectUrl = options?.redirectUri ?? rawSettings.callbackUrl ?? "http://127.0.0.1/callback";
	const settings =
		(rawSettings.clientRegistration ?? "auto") === "auto"
			? { ...rawSettings, clientRegistration: "dcr" }
			: rawSettings;
	const signIn = { serverUrl, store, settings, redirectUrl, signal, clientName: piConfig.APP_NAME ?? "pi" };
	const authorization = await oauth.startMcpSignIn(signIn);
	if (authorization.kind !== "redirect") return;
	await open(assertSafeAuthorizationUrl(authorization.authorizationUrl));
	const rawRedirect = await prompt(signal);
	if (!rawRedirect?.trim()) throw Error("Authorization cancelled");
	const response = oauth.responseFromRedirectUrl(rawRedirect, authorization);
	await oauth.completeMcpSignIn({ ...signIn, authorization, response });
}

function formatMcpTool(
	entryConfig: Entry["config"],
	tool: { name: string; description?: string },
): { name: string; exposure: string; description?: string } {
	const desc =
		typeof tool.description === "string"
			? tool.description.replaceAll(/\s+/gu, " ").trim().slice(0, 240)
			: "";
	return {
		name: tool.name,
		exposure: config.getMcpToolExposure(entryConfig, tool.name),
		...(desc ? { description: desc } : {}),
	};
}

async function fetchMcpTools(
	entry: Entry,
	connect: (entry: Entry, credentials?: Credentials, trackedSecrets?: Set<string>) => Connection,
	timeoutMs = MCP_TOOLS_TIMEOUT_MS,
) {
	if (entry.config.enabled === false) throw Error("Disabled MCP server");
	const seenSecrets = new Set<string>();
	const client = connect(entry, undefined, seenSecrets);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			client.getClient(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					reject(Error(`MCP tool probe timed out after ${Math.round(timeoutMs / 1000)}s`));
				}, timeoutMs);
			}),
		]);
		return client.tools.map((tool) => formatMcpTool(entry.config, tool));
	} catch (err) {
		throw sanitizeMcpError(err, seenSecrets, "MCP connection failed");
	} finally {
		if (timer) clearTimeout(timer);
		await client.close().catch(() => undefined);
	}
}

export function mcpSettings(agentDir: string, scope?: McpSettingsScope) {
	const { readConfig, list, remove, toggle, connect, find } = mcpCatalog(agentDir, scope);
	return {
		readConfig,
		list,
		remove,
		toggle,
		tools: (id: unknown, timeoutMs?: number) => fetchMcpTools(find(id), connect, timeoutMs),
		async connectors() {
			const credentials = createCredentialStore(agentDir);
			return list().flatMap((entry) => {
				const url = resolveOAuthUrl(entry.config);
				return url
					? [
							{
								id: entry.name,
								name: entry.name,
								connected: Boolean(credentials.tokens(entry.name, url)),
							},
						]
					: [];
			});
		},
		async authorize(
			id: unknown,
			open: (url: string) => Promise<void>,
			prompt: (signal: AbortSignal) => Promise<string | undefined>,
			options?: { redirectUri?: string; manualOnly?: boolean },
		) {
			const entry = find(id);
			const credentials = createCredentialStore(agentDir);
			const seenSecrets = new Set<string>();
			const client = connect(entry, credentials, seenSecrets);
			const ctrl = new AbortController();
			try {
				const serverUrl = client.oauthUrl;
				if (!serverUrl) throw Error("No connector OAuth");
				await runMcpSignIn({
					serverUrl,
					store: credentials.forServer(entry.name, serverUrl),
					rawSettings: client.oauthSettings(),
					signal: ctrl.signal,
					open,
					prompt,
					ctrl,
					options,
				});
				if (!credentials.tokens(entry.name, serverUrl)) throw Error("Login not confirmed");
			} catch (err) {
				throw sanitizeMcpError(err, seenSecrets, "OAuth authorization failed");
			} finally {
				ctrl.abort();
				await client.close().catch(() => undefined);
			}
		},
	};
}
