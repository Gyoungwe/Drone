import { lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { REDACTED, redactSecrets } from "@gyoungwe/drone-contracts";
import { ensureBuiltinMcpEnabled, readMcpConfigReadOnly, readSessionMcpConfig } from "./mcp-config";
import type { McpServerEntry, ModelRuntime } from "./sdk";

// Same installed Pi 1.9 managers as builtin:mcp. No session/cwd trust is implied by Settings.
const pi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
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
const config: {
	addMcpServerConfig(path: string, name: string, config: Entry["config"]): boolean;
	removeMcpServerConfig(path: string, name: string): boolean;
	updateMcpServerConfig(
		path: string,
		name: string,
		patch: { enabled: boolean },
		options?: { override?: boolean },
	): void;
	getMcpToolExposure(config: Entry["config"], name: string): string;
} = pi("./extensions/mcp/config.js");
const runtime: {
	McpServerConnection: new (options: {
		entry: Entry;
		cwd: string;
		createTransport: unknown;
		credentials: Credentials;
		providerToken?: (provider: string) => Promise<string | undefined>;
		onTools: () => void;
	}) => Connection;
	McpOAuthCredentialStore: new () => Credentials;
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
function loadPiMcpOAuth(): Promise<PiMcpOAuthModule> {
	return import("@earendil-works/pi-mcp/oauth") as unknown as Promise<PiMcpOAuthModule>;
}

/**
 * Which project Settings reads MCP for. Without it Settings sees the global `mcp.json` only, as
 * before; with it a trusted project's `.pi/mcp.json` servers and overrides join, like the session.
 */
export interface McpSettingsScope {
	readonly cwd: string;
	readonly projectTrusted: boolean;
	/** The `/login` token for `"auth": { "provider" }` servers, like the session runtime. */
	readonly providerToken?: (provider: string) => Promise<string | undefined>;
}

/**
 * The session runtime's provider token lookup (`ModelRegistry.getApiKeyForProvider`): the token
 * goes straight to the MCP transport and is never returned to Settings callers.
 */
export function runtimeProviderToken(
	getRuntime: () => Promise<Pick<ModelRuntime, "getAuth">>,
): (provider: string) => Promise<string | undefined> {
	return async (provider) => {
		try {
			const auth = await (await getRuntime()).getAuth(provider);
			return auth?.auth.apiKey;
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

/** The mcp.json a toggle writes: a project override/definition stays in the project file. */
function toggleTarget(entry: Entry, globalPath: string): { path: string; override: boolean } {
	if (entry.override) return { path: entry.override, override: true };
	if (entry.scope === "project") return { path: entry.source, override: false };
	return { path: globalPath, override: false };
}

function writeMcpToggle(entry: Entry, globalPath: string, enabled: boolean): void {
	const target = toggleTarget(entry, globalPath);
	if (target.path === globalPath) {
		config.updateMcpServerConfig(globalPath, entry.name, { enabled });
		return;
	}
	try {
		if (lstatSync(target.path).isSymbolicLink()) throw Error("Project MCP config must not be a symlink");
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
	}
	config.updateMcpServerConfig(target.path, entry.name, { enabled }, { override: target.override });
}

function mcpCatalog(agentDir: string, scope?: McpSettingsScope) {
	const path = join(agentDir, "mcp.json");
	const cwd = scope?.cwd ?? agentDir;
	// A project view reads without migrating (listing never writes the project's or the user's files).
	const readConfig = () =>
		scope
			? readMcpConfigReadOnly(agentDir, cwd, scope.projectTrusted)
			: readSessionMcpConfig(agentDir, agentDir, false);
	const list = () => readConfig().servers;
	const find = (id: unknown) => {
		const entry = list().find((s) => s.name === id);
		if (!entry) throw Error("Unknown MCP server");
		return entry;
	};
	const connect = (
		entry: Entry,
		credentials = new runtime.McpOAuthCredentialStore(),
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
		add(name: string, url: string) {
			if (
				!/^[a-zA-Z0-9_-]{1,64}$/.test(name) ||
				name === "prototype" ||
				Object.hasOwn(Object.prototype, name) ||
				list().some((s) => s.name === name)
			)
				throw Error("Invalid or duplicate server");
			const endpoint = new URL(url);
			if (
				endpoint.protocol !== "https:" ||
				endpoint.username ||
				endpoint.password ||
				endpoint.search ||
				endpoint.hash
			)
				throw Error("Expected HTTPS endpoint without credentials");
			config.addMcpServerConfig(path, name, { url: endpoint.href, exposure: "deferred" });
			ensureBuiltinMcpEnabled(agentDir);
			return find(name);
		},
		remove(id: unknown) {
			const { name, scope: entryScope, override } = find(id);
			if (entryScope === "project" || override) throw Error("Project MCP servers are edited in .pi/mcp.json");
			config.removeMcpServerConfig(path, name);
			if (list().some((s) => s.name === name)) throw Error("Server removal failed");
		},
		toggle(id: unknown, enabled: boolean) {
			const current = find(id);
			writeMcpToggle(current, path, enabled);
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
) {
	if (entry.config.enabled === false) throw Error("Disabled MCP server");
	const seenSecrets = new Set<string>();
	const client = connect(entry, undefined, seenSecrets);
	try {
		await client.getClient();
		return client.tools.map((tool) => formatMcpTool(entry.config, tool));
	} catch (err) {
		throw sanitizeMcpError(err, seenSecrets, "MCP connection failed");
	} finally {
		await client.close();
	}
}

export function mcpSettings(agentDir: string, scope?: McpSettingsScope) {
	const { readConfig, list, add, remove, toggle, connect, find } = mcpCatalog(agentDir, scope);
	return {
		readConfig,
		list,
		add,
		remove,
		toggle,
		tools: (id: unknown) => fetchMcpTools(find(id), connect),
		async connectors() {
			const credentials = new runtime.McpOAuthCredentialStore();
			return Promise.all(
				list().map(async (entry) => {
					const client = connect(entry, credentials);
					try {
						const url = client.oauthUrl;
						return url
							? [
									{
										id: entry.name,
										name: entry.name,
										connected: Boolean(credentials.tokens(entry.name, url)),
									},
								]
							: [];
					} finally {
						await client.close();
					}
				}),
			).then((rows) => rows.flat());
		},
		async authorize(
			id: unknown,
			open: (url: string) => Promise<void>,
			prompt: (signal: AbortSignal) => Promise<string | undefined>,
			options?: { redirectUri?: string; manualOnly?: boolean },
		) {
			const entry = find(id);
			const credentials = new runtime.McpOAuthCredentialStore();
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
				await client.close();
			}
		},
	};
}
