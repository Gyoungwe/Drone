import { join } from "node:path";
import { HostCredentialVault, normalizeWebdavOrigin } from "../../extensions/credential-vault";
import { localFileKeyProtector } from "../../storage/host-signing-key";
import { preferences } from "../state";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";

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
	detail: string;
}

function sanitizeWebdavError(raw: string): string {
	return raw
		.replaceAll(/\bBasic\s+[A-Za-z0-9+/=]+/giu, "Basic [REDACTED]")
		.replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]")
		.replaceAll(/(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/giu, "$1=[REDACTED]")
		.replaceAll(/https?:\/\/[^/\s@]+@/giu, "https://[REDACTED]@")
		.slice(0, 240);
}

function resolveVault(ctx: NshHostContext): HostCredentialVault {
	if (ctx.backend.extensionCredentials) return ctx.backend.extensionCredentials;
	return new HostCredentialVault(
		join(ctx.agentDir, "drone-host-credentials.json"),
		() => localFileKeyProtector,
	);
}

async function probeWebdav(
	fetchImpl: typeof fetch,
	url: string,
	username: string,
	password: string,
): Promise<WebdavTestResult> {
	const start = Date.now();
	try {
		const auth = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
		const res = await fetchImpl(url, {
			method: "PROPFIND",
			headers: { Depth: "0", Authorization: `Basic ${auth}` },
			signal: AbortSignal.timeout(WEBDAV_TIMEOUT_MS),
		});
		const latencyMs = Date.now() - start;
		if (res.ok || res.status === 207) return { ok: true, latencyMs, status: res.status, message: "OK" };
		return {
			ok: false,
			latencyMs,
			status: res.status,
			message: `WebDAV HTTP ${res.status} ${res.statusText || ""}`.trim(),
		};
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			latencyMs: Date.now() - start,
			message: sanitizeWebdavError(msg) || "WebDAV connection failed",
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
		if (prev.webdavUrl) await vault.clearWebdav(prev.webdavUrl).catch(() => undefined);
		await state.update((old) => ({ ...old, webdavUrl: "", webdavEnabled: false, webdavUsername: "" }));
		return { ok: true, url: "", username: "", passwordSet: false, enabled: false };
	}
	let origin: string;
	try {
		origin = normalizeWebdavOrigin(rawUrl);
	} catch (error) {
		throw new NshHostError("INVALID_ARGS", error instanceof Error ? error.message : "Invalid WebDAV URL");
	}
	const existing = await vault.webdav(origin);
	if (password && password.length > 0) await vault.saveWebdav(origin, username, password);
	else if (existing && username && existing.username !== username)
		await vault.saveWebdav(origin, username, existing.password);
	await state.update((old) => ({
		...old,
		webdavUrl: origin,
		webdavEnabled: enabled,
		webdavUsername: username,
	}));
	const stored = await vault.webdav(origin);
	return { ok: true, url: origin, username, passwordSet: Boolean(stored?.password), enabled };
}

export function webdavHandlers(
	ctx: NshHostContext,
	fetchImpl: typeof fetch = globalThis.fetch,
): Record<string, RpcHandler> {
	const state = preferences(ctx);
	const vault = resolveVault(ctx);

	return {
		"settings.saveWebdavCredentials": (rawInput) => saveCredentials(state, vault, rawInput),
		"settings.testWebdav": async (): Promise<WebdavTestResult> => {
			const url = (await state.read()).webdavUrl?.trim();
			if (!url) return { ok: false, latencyMs: 0, message: "WebDAV endpoint is not configured" };
			const cred = await vault.webdav(url).catch(() => null);
			if (!cred) return { ok: false, latencyMs: 0, message: "WebDAV credentials are not configured" };
			return probeWebdav(fetchImpl, url, cred.username, cred.password);
		},
		"settings.syncWebdavNow": async (): Promise<WebdavSyncResult> => {
			const prefs = await state.read();
			const url = prefs.webdavUrl?.trim();
			if (!prefs.webdavEnabled || !url)
				return { ok: false, detail: "WebDAV sync is disabled or unconfigured" };
			const cred = await vault.webdav(url).catch(() => null);
			if (!cred) return { ok: false, detail: "WebDAV credentials are missing" };
			const check = await probeWebdav(fetchImpl, url, cred.username, cred.password);
			if (!check.ok) return { ok: false, detail: check.message };
			return {
				ok: true,
				syncedAt: new Date().toISOString(),
				detail: `Connected to ${url} (${check.latencyMs}ms)`,
			};
		},
	};
}

export async function isWebdavPasswordSet(ctx: NshHostContext, url?: string): Promise<boolean> {
	if (!url?.trim()) return false;
	const cred = await resolveVault(ctx)
		.webdav(url)
		.catch(() => null);
	return Boolean(cred?.password);
}
