import { createRequire } from "node:module";
import { join } from "node:path";
import { REDACTED, redactSecrets } from "@gyoungwe/drone-contracts";
import { ensureBuiltinMcpEnabled, readSessionMcpConfig } from "./mcp-config";
import type { McpServerEntry } from "./sdk";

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
	updateMcpServerConfig(path: string, name: string, patch: { enabled: boolean }): void;
	getMcpToolExposure(config: Entry["config"], name: string): string;
} = pi("./extensions/mcp/config.js");
const runtime: {
	McpServerConnection: new (options: {
		entry: Entry;
		cwd: string;
		createTransport: unknown;
		credentials: Credentials;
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

function mcpCatalog(agentDir: string) {
	const path = join(agentDir, "mcp.json");
	const list = () => readSessionMcpConfig(agentDir, agentDir, false).servers;
	const find = (id: unknown) => {
		const entry = list().find((s) => s.name === id);
		if (!entry) throw Error("Unknown MCP server");
		return entry;
	};
	const connect = (entry: Entry, credentials = new runtime.McpOAuthCredentialStore()) =>
		new runtime.McpServerConnection({
			entry,
			cwd: agentDir,
			credentials,
			createTransport: runtime.createDefaultTransport,
			onTools: () => undefined,
		});
	return {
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
			const { name } = find(id);
			config.removeMcpServerConfig(path, name);
			if (list().some((s) => s.name === name)) throw Error("Server removal failed");
		},
		toggle(id: unknown, enabled: boolean) {
			const { name } = find(id);
			config.updateMcpServerConfig(path, name, { enabled });
			if (enabled) ensureBuiltinMcpEnabled(agentDir);
			const entry = find(name);
			if ((entry.config.enabled !== false) !== enabled) throw Error("Server update failed");
			return entry;
		},
		find,
		connect,
	};
}
function sanitizeOAuthError(err: unknown): Error {
	const raw = err instanceof Error ? err.message : String(err);
	const redacted = redactSecrets(raw, undefined, REDACTED, { highEntropy: false })
		.replaceAll(/\b(code|state)=([^&\s"']+)/giu, `$1=${REDACTED}`)
		.trim();
	return Error(redacted ? redacted.slice(0, 240) : "OAuth authorization failed");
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

export function mcpSettings(agentDir: string) {
	const { list, add, remove, toggle, connect, find } = mcpCatalog(agentDir);
	return {
		list,
		add,
		remove,
		toggle,
		async tools(id: unknown) {
			const entry = find(id);
			if (entry.config.enabled === false) throw Error("Disabled MCP server");
			const client = connect(entry);
			try {
				await client.getClient();
				return client.tools.map((tool) => formatMcpTool(entry.config, tool));
			} finally {
				await client.close();
			}
		},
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
			const client = connect(entry, credentials);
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
				throw sanitizeOAuthError(err);
			} finally {
				ctrl.abort();
				await client.close();
			}
		},
	};
}
