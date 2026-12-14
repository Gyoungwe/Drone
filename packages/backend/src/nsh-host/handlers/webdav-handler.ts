import { lookup as dnsLookup } from "node:dns/promises";
import { join } from "node:path";
import { readBundledExtensions } from "../../extensions/bundled";
import { HostCredentialVault, normalizeWebdavOrigin } from "../../extensions/credential-vault";
import { KNOWLEDGE_CREDENTIAL_BRAND } from "../../extensions/harness";
import { openExtensionReadHost } from "../../session-engine/extension-read-host";
import type { InlineExtension } from "../../session-engine/sdk";
import { localFileKeyProtector } from "../../storage/host-signing-key";
import { disabledExtensions } from "../extension-state";
import { preferences } from "../state";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import { isBlockedWebdavHost, isIpLiteralHost, sanitizeSecretText } from "./settings-guards";

const WEBDAV_TIMEOUT_MS = 8_000;

export interface WebdavCredentialsInput {
	url?: unknown;
	username?: unknown;
	password?: unknown;
	enabled?: unknown;
}

export interface WebdavSaveResult {
	ok: true;
	url: string;
	username: string;
	passwordSet: boolean;
	enabled: boolean;
}

export interface WebdavTestResult {
	ok: boolean;
	latencyMs: number;
	status?: number;
	message: string;
}

export interface WebdavSyncResult {
	ok: boolean;
	syncedAt?: string;
	message: string;
	detail: string;
}

export interface WebdavHandlerOptions {
	readonly openHost?: typeof openExtensionReadHost;
	readonly lookupImpl?: (hostname: string) => Promise<readonly string[]>;
}

/** Validate a full WebDAV endpoint (preserving path) while deriving its vault origin key. */
export function normalizeWebdavEndpoint(raw: string): { endpoint: string; origin: string } {
	let parsed: URL;
	try {
		parsed = new URL(raw.trim());
	} catch {
		throw new NshHostError("INVALID_ARGS", "Invalid WebDAV URL");
	}
	if (parsed.username || parsed.password || parsed.search || parsed.hash) {
		throw new NshHostError(
			"INVALID_ARGS",
			"WebDAV endpoint must not contain credentials, query, or fragment",
		);
	}
	if (isBlockedWebdavHost(parsed.hostname)) {
		throw new NshHostError("INVALID_ARGS", "Link-local or metadata WebDAV endpoint is not allowed");
	}
	let origin: string;
	try {
		origin = normalizeWebdavOrigin(parsed.origin);
	} catch (error) {
		throw new NshHostError("INVALID_ARGS", error instanceof Error ? error.message : "Invalid WebDAV URL");
	}
	const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
	return { endpoint: `${origin}${pathname}`, origin };
}

function webdavOriginFromStored(rawUrl: string): string | null {
	try {
		return normalizeWebdavEndpoint(rawUrl).origin;
	} catch {
		return null;
	}
}

function resolveVault(ctx: NshHostContext): HostCredentialVault {
	if (ctx.backend.extensionCredentials) return ctx.backend.extensionCredentials;
	return new HostCredentialVault(
		join(ctx.agentDir, "drone-host-credentials.json"),
		() => localFileKeyProtector,
	);
}

function makeKnowledgeCredentialBridge(vault: HostCredentialVault): InlineExtension {
	return {
		name: "drone-webdav-credential-bridge",
		factory: (pi) => {
			pi.events.on("pi-knowledge:credential", (raw: unknown) => {
				if (!raw || typeof raw !== "object") return;
				const payload = raw as Record<string, unknown>;
				if (payload.v !== 1 || payload.kind !== "webdav" || typeof payload.endpoint !== "string") return;
				const reply =
					typeof payload.reply === "function" ? (payload.reply as (value: unknown) => void) : undefined;
				reply?.(
					vault
						.webdav(payload.endpoint)
						.then((found) =>
							found
								? {
										[KNOWLEDGE_CREDENTIAL_BRAND]: true,
										v: 1,
										username: found.username,
										password: found.password,
									}
								: null,
						)
						.catch(() => null),
				);
			});
		},
	};
}

/** Delegates WebDAV probe to pi-knowledge's `knowledge_cloud_sync` tool when available and configured. */
async function probeViaPiKnowledge(
	ctx: NshHostContext,
	vault: HostCredentialVault,
	password: string,
	openHost: typeof openExtensionReadHost,
): Promise<WebdavTestResult | null> {
	if ((await disabledExtensions(ctx).read()).includes("pi-knowledge")) return null;
	const pkg = readBundledExtensions(ctx.extensionRoots ?? []).find((p) => p.key === "pi-knowledge");
	if (!pkg?.entries.length) return null;
	const start = Date.now();
	let host: Awaited<ReturnType<typeof openExtensionReadHost>> | undefined;
	try {
		host = await openHost({
			agentDir: ctx.agentDir,
			cwd: ctx.agentDir,
			extensionPaths: pkg.entries,
			extensionFactories: [makeKnowledgeCredentialBridge(vault)],
		});
		const raw = (await host.callTool("knowledge_cloud_sync", { action: "probe" }, ctx.defaultCwd)) as Record<
			string,
			unknown
		> | null;
		const latencyMs = Date.now() - start;
		if (!raw || typeof raw !== "object") return null;
		if (raw.status === "ok") return { ok: true, latencyMs, status: 207, message: "OK" };
		if (raw.status === "failed") {
			const reason = typeof raw.reason === "string" ? raw.reason : "";
			if (reason === "not_configured") return null;
			return {
				ok: false,
				latencyMs,
				message: sanitizeSecretText(reason, "WebDAV connection failed", [password]),
			};
		}
		return null;
	} catch {
		return null;
	} finally {
		await host?.dispose().catch(() => undefined);
	}
}

async function assertSafeWebdavDns(
	rawUrl: string,
	shouldLookup: boolean,
	lookupImpl?: (hostname: string) => Promise<readonly string[]>,
): Promise<void> {
	const parsed = new URL(rawUrl);
	if (isBlockedWebdavHost(parsed.hostname)) {
		throw new NshHostError("SSRF_BLOCKED", "Link-local or metadata WebDAV endpoint is not allowed");
	}
	if (!shouldLookup || isIpLiteralHost(parsed.hostname)) return;
	const addresses = lookupImpl
		? await lookupImpl(parsed.hostname)
		: (await dnsLookup(parsed.hostname, { all: true })).map((entry) => entry.address);
	if (addresses.length === 0) {
		throw new NshHostError("NETWORK_ERROR", `Empty DNS lookup for ${parsed.hostname}`);
	}
	for (const addr of addresses) {
		if (isBlockedWebdavHost(addr)) {
			throw new NshHostError("SSRF_BLOCKED", `Blocked resolved WebDAV address for ${parsed.hostname}`);
		}
	}
}

async function probeWebdavFallback(
	fetchImpl: typeof fetch,
	url: string,
	username: string,
	password: string,
	lookupImpl?: (hostname: string) => Promise<readonly string[]>,
): Promise<WebdavTestResult> {
	const start = Date.now();
	try {
		await assertSafeWebdavDns(url, Boolean(lookupImpl) || fetchImpl === globalThis.fetch, lookupImpl);
		const auth = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
		const res = await fetchImpl(url, {
			method: "PROPFIND",
			headers: { Depth: "0", Authorization: `Basic ${auth}` },
			redirect: "manual",
			signal: AbortSignal.timeout(WEBDAV_TIMEOUT_MS),
		});
		const latencyMs = Date.now() - start;
		await res.body?.cancel().catch(() => undefined);
		if (res.ok || res.status === 207) return { ok: true, latencyMs, status: res.status, message: "OK" };
		return {
			ok: false,
			latencyMs,
			status: res.status,
			message: `WebDAV HTTP ${res.status} ${sanitizeSecretText(res.statusText, "", [password])}`.trim(),
		};
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			latencyMs: Date.now() - start,
			message: sanitizeSecretText(msg, "WebDAV connection failed", [password]),
		};
	}
}

function parseSaveInput(rawInput: unknown): {
	url: string;
	username: string;
	password?: string;
	enabled: boolean;
} {
	if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
		throw new NshHostError("INVALID_ARGS", "Expected WebDAV credentials object");
	}
	const input = rawInput as WebdavCredentialsInput;
	const url = typeof input.url === "string" ? input.url.trim() : "";
	const username = typeof input.username === "string" ? input.username.trim() : "";
	if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
		throw new NshHostError("INVALID_ARGS", "Expected boolean enabled");
	}
	if (input.password !== undefined && typeof input.password !== "string") {
		throw new NshHostError("INVALID_ARGS", "Expected string password");
	}
	return { url, username, password: input.password, enabled: input.enabled ?? Boolean(url) };
}

async function saveCredentials(
	state: ReturnType<typeof preferences>,
	vault: HostCredentialVault,
	rawInput: unknown,
): Promise<WebdavSaveResult> {
	const { url: rawUrl, username, password, enabled } = parseSaveInput(rawInput);
	if (!rawUrl) {
		const prev = await state.read();
		const prevOrigin = prev.webdavUrl ? webdavOriginFromStored(prev.webdavUrl) : null;
		if (prevOrigin) await vault.clearWebdav(prevOrigin).catch(() => undefined);
		await state.update((old) => ({ ...old, webdavUrl: "", webdavEnabled: false, webdavUsername: "" }));
		return { ok: true, url: "", username: "", passwordSet: false, enabled: false };
	}
	const { endpoint, origin } = normalizeWebdavEndpoint(rawUrl);
	const existing = await vault.webdav(origin);
	if (password && password.length > 0) await vault.saveWebdav(origin, username, password);
	else if (existing && username && existing.username !== username)
		await vault.saveWebdav(origin, username, existing.password);
	await state.update((old) => ({
		...old,
		webdavUrl: endpoint,
		webdavEnabled: enabled,
		webdavUsername: username,
	}));
	const stored = await vault.webdav(origin);
	return { ok: true, url: endpoint, username, passwordSet: Boolean(stored?.password), enabled };
}

export function webdavHandlers(
	ctx: NshHostContext,
	fetchImpl: typeof fetch = globalThis.fetch,
	options: WebdavHandlerOptions = {},
): Record<string, RpcHandler> {
	const state = preferences(ctx);
	const vault = resolveVault(ctx);
	const openHost = options.openHost ?? openExtensionReadHost;
	const runProbe = async (url: string, username: string, password: string): Promise<WebdavTestResult> => {
		if (fetchImpl === globalThis.fetch || options.openHost) {
			const delegated = await probeViaPiKnowledge(ctx, vault, password, openHost);
			if (delegated) return delegated;
		}
		return probeWebdavFallback(fetchImpl, url, username, password, options.lookupImpl);
	};

	return {
		"settings.saveWebdavCredentials": (rawInput) => saveCredentials(state, vault, rawInput),
		"settings.testWebdav": async (): Promise<WebdavTestResult> => {
			const url = (await state.read()).webdavUrl?.trim();
			if (!url) return { ok: false, latencyMs: 0, message: "WebDAV endpoint is not configured" };
			const origin = webdavOriginFromStored(url);
			if (!origin) return { ok: false, latencyMs: 0, message: "WebDAV endpoint is invalid" };
			const cred = await vault.webdav(origin).catch(() => null);
			if (!cred) return { ok: false, latencyMs: 0, message: "WebDAV credentials are not configured" };
			return runProbe(url, cred.username, cred.password);
		},
		"settings.syncWebdavNow": async (): Promise<WebdavSyncResult> => {
			const prefs = await state.read();
			const url = prefs.webdavUrl?.trim();
			if (!prefs.webdavEnabled || !url) {
				const msg = "WebDAV sync is disabled or unconfigured";
				return { ok: false, message: msg, detail: msg };
			}
			const origin = webdavOriginFromStored(url);
			if (!origin) {
				const msg = "WebDAV endpoint is invalid";
				return { ok: false, message: msg, detail: msg };
			}
			const cred = await vault.webdav(origin).catch(() => null);
			if (!cred) {
				const msg = "WebDAV credentials are missing";
				return { ok: false, message: msg, detail: msg };
			}
			const check = await runProbe(url, cred.username, cred.password);
			if (!check.ok) return { ok: false, message: check.message, detail: check.message };
			const detail = `Connected to ${url} (${check.latencyMs}ms)`;
			return { ok: true, syncedAt: new Date().toISOString(), message: detail, detail };
		},
	};
}

export async function isWebdavPasswordSet(ctx: NshHostContext, url?: string): Promise<boolean> {
	if (!url?.trim()) return false;
	const origin = webdavOriginFromStored(url);
	if (!origin) return false;
	const cred = await resolveVault(ctx)
		.webdav(origin)
		.catch(() => null);
	return Boolean(cred?.password);
}
