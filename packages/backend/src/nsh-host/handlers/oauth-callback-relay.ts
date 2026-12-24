import { timingSafeEqual } from "node:crypto";
import { request as httpRequest } from "node:http";
import { hasControlChar, REDACTED, stripUrlCredentialsAndQuery } from "@gyoungwe/drone-contracts";
import { NshHostError } from "../types";
import { sanitizeSecretText } from "./settings-guards";

const MAX_CALLBACK_URL_LEN = 4_096;
const LOOPBACK_RELAY_TIMEOUT_MS = 10_000;
const MAX_LOOPBACK_RESPONSE_BYTES = 64 * 1024;
const LOOPBACK_AUTHORITY_RE = /^http:\/\/(localhost|127\.0\.0\.1):([1-9]\d{0,4})(?:[/?#]|$)/i;
const UNSAFE_LOOPBACK_PATH_RE = /\/\/|\.\.|%2e|%2f|%5c|\\/iu;
const OAUTH_CODE_ASSIGN_RE =
	/(["']?\b(?:code|oauth_code|auth_code|authorization_code|code_verifier|client_assertion|device_code|user_code|session_token|state)\b["']?\s*[:=]\s*)(?:"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'|[^\s&"';,}]+)/gi;
const GOOGLE_OAUTH_CODE_RE = /(?<![A-Za-z0-9_])4(?:\/|%2f)[0-9][A-Za-z0-9._-]{4,}/gi;

export function sanitizeAuthError(raw: unknown, fallback: string): string {
	const text = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
	if (!text.trim()) return fallback;
	const stripped = stripUrlCredentialsAndQuery(text, "[URL omitted]")
		.replaceAll(OAUTH_CODE_ASSIGN_RE, `$1${REDACTED}`)
		.replaceAll(GOOGLE_OAUTH_CODE_RE, REDACTED);
	return sanitizeSecretText(stripped, fallback);
}

export interface LoopbackTarget {
	readonly host: "localhost" | "127.0.0.1";
	readonly port: number;
	readonly pathname: string;
}

export interface LoopbackRelayOptions {
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly maxResponseBytes?: number;
}

function timingSafeStringEqual(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	return bufA.length === bufB.length && bufA.length > 0 && timingSafeEqual(bufA, bufB);
}

function parseStrictLoopbackUrl(raw: string, maxLen: number) {
	if (!raw || raw.length > maxLen || hasControlChar(raw, { includeLineSeparators: true })) return null;
	const match = LOOPBACK_AUTHORITY_RE.exec(raw);
	const host = match?.[1]?.toLowerCase();
	const port = Number(match?.[2] ?? 0);
	if (!match || (host !== "localhost" && host !== "127.0.0.1") || !Number.isInteger(port) || port > 65_535) {
		return null;
	}
	const pathStart = match[0].endsWith("/") ? match[0].length - 1 : match[0].length;
	const rawPath = raw.slice(pathStart).split(/[?#]/, 1)[0] ?? "";
	if (/\s/u.test(rawPath) || UNSAFE_LOOPBACK_PATH_RE.test(rawPath) || !URL.canParse(raw)) return null;
	const parsed = new URL(raw);
	const effectivePort = parsed.port ? Number(parsed.port) : 80;
	if (
		parsed.protocol !== "http:" ||
		parsed.username ||
		parsed.password ||
		(parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") ||
		effectivePort !== port ||
		(rawPath || "/") !== parsed.pathname
	) {
		return null;
	}
	return { parsed, host: host as "localhost" | "127.0.0.1", port };
}

export function parseLoopbackRedirectTarget(authUrl: string): LoopbackTarget | undefined {
	if (!URL.canParse(authUrl)) return undefined;
	const params = new URL(authUrl).searchParams;
	const redirects = params.getAll("redirect_uri");
	if (redirects.length !== 1 || !redirects[0]) return undefined;
	const states = params.getAll("state");
	if (states.length > 1 || (states.length === 1 && !states[0]?.trim())) return undefined;
	const checked = parseStrictLoopbackUrl(redirects[0], 2_048);
	return checked && !checked.parsed.hash && !checked.parsed.search
		? { host: checked.host, port: checked.port, pathname: checked.parsed.pathname }
		: undefined;
}

export function extractAuthUrlState(authUrl: string): string | undefined {
	if (!URL.canParse(authUrl)) return undefined;
	const states = new URL(authUrl).searchParams.getAll("state");
	if (states.length === 0) return undefined;
	return states.length === 1 && states[0]?.trim() ? states[0] : "";
}

export function validateLoopbackCallbackUrl(
	rawCallback: string,
	target: LoopbackTarget,
	expectedState?: string,
): { readonly search: string } {
	const checked = parseStrictLoopbackUrl(rawCallback, MAX_CALLBACK_URL_LEN);
	if (!checked) throw new NshHostError("INVALID_ARGS", "请粘贴合法的本地 http://localhost 回调地址");
	if (checked.port !== target.port || checked.parsed.pathname !== target.pathname) {
		throw new NshHostError("INVALID_ARGS", "回调地址端口或路径与当前授权会话不匹配");
	}
	const params = checked.parsed.searchParams;
	const codes = params.getAll("code");
	const errors = params.getAll("error");
	const states = params.getAll("state");
	if (codes.length > 1 || errors.length > 1 || states.length > 1) {
		throw new NshHostError("INVALID_ARGS", "回调地址包含重复的 OAuth 参数");
	}
	const hasCode = codes.length === 1;
	const hasError = errors.length === 1;
	if ((hasCode && !codes[0]?.trim()) || (hasError && !errors[0]?.trim()) || hasCode === hasError) {
		throw new NshHostError("INVALID_ARGS", "回调地址缺少有效的 code 或 error 参数");
	}
	if (
		expectedState !== undefined &&
		(states.length !== 1 || !timingSafeStringEqual(states[0] ?? "", expectedState))
	) {
		throw new NshHostError("INVALID_ARGS", "回调地址 state 参数与当前授权会话不匹配");
	}
	return { search: checked.parsed.search };
}

export function sendPinnedLoopbackCallback(
	target: LoopbackTarget,
	search: string,
	options?: LoopbackRelayOptions,
): Promise<void> {
	if (options?.signal?.aborted) return Promise.reject(new NshHostError("CANCELLED", "授权已取消"));
	const timeoutMs = options?.timeoutMs ?? LOOPBACK_RELAY_TIMEOUT_MS;
	const maxBytes = options?.maxResponseBytes ?? MAX_LOOPBACK_RESPONSE_BYTES;
	return new Promise((resolve, reject) => {
		let settled = false;
		let receivedBytes = 0;
		const cleanup = () => {
			clearTimeout(timer);
			options?.signal?.removeEventListener("abort", onAbort);
		};
		const succeed = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve();
		};
		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};
		const req = httpRequest(
			{
				hostname: "127.0.0.1",
				family: 4,
				port: target.port,
				path: `${target.pathname}${search}`,
				method: "GET",
				headers: { Host: `${target.host}:${target.port}`, Connection: "close" },
			},
			(res) => {
				res.on("data", (chunk: Buffer) => {
					receivedBytes += chunk.length;
					if (receivedBytes > maxBytes) {
						succeed();
						res.destroy();
					}
				});
				res.once("end", succeed);
				res.once("close", succeed);
				res.once("error", succeed);
			},
		);
		const onAbort = () => {
			fail(new NshHostError("CANCELLED", "授权已取消"));
			req.destroy();
		};
		const timer = setTimeout(() => {
			fail(new NshHostError("AUTH_FAILED", "本地回调服务未响应，请重试或切换「手动授权码模式」"));
			req.destroy();
		}, timeoutMs);
		timer.unref?.();
		options?.signal?.addEventListener("abort", onAbort, { once: true });
		req.once("error", () =>
			fail(new NshHostError("AUTH_FAILED", "本地回调服务未响应，请重试或切换「手动授权码模式」")),
		);
		req.end();
	});
}
