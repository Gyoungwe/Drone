import { timingSafeEqual } from "node:crypto";
import { request as httpRequest } from "node:http";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import { NshHostError } from "../types";

const MAX_CALLBACK_URL_LEN = 4_096;
const LOOPBACK_RELAY_TIMEOUT_MS = 10_000;
const LOOPBACK_AUTHORITY_RE = /^http:\/\/(localhost|127\.0\.0\.1):([1-9]\d{0,4})(?:[/?#]|$)/i;

export interface LoopbackTarget {
	readonly host: "localhost" | "127.0.0.1";
	readonly port: number;
	readonly pathname: string;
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
	if (/\.\.|%2f|%5c|\\/iu.test(rawPath) || !URL.canParse(raw)) return null;
	const parsed = new URL(raw);
	if (
		parsed.protocol !== "http:" ||
		parsed.username ||
		parsed.password ||
		(parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") ||
		Number(parsed.port) !== port
	) {
		return null;
	}
	return { parsed, host: host as "localhost" | "127.0.0.1", port };
}

export function parseLoopbackRedirectTarget(authUrl: string): LoopbackTarget | undefined {
	if (!URL.canParse(authUrl)) return undefined;
	const redirects = new URL(authUrl).searchParams.getAll("redirect_uri");
	if (redirects.length !== 1 || !redirects[0]) return undefined;
	const checked = parseStrictLoopbackUrl(redirects[0], 2_048);
	return checked && !checked.parsed.hash
		? { host: checked.host, port: checked.port, pathname: checked.parsed.pathname }
		: undefined;
}

export function extractAuthUrlState(authUrl: string): string | undefined {
	if (!URL.canParse(authUrl)) return undefined;
	const states = new URL(authUrl).searchParams.getAll("state");
	return states.length === 1 && states[0] ? states[0] : undefined;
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
	if (!params.get("code")?.trim() && !params.get("error")?.trim()) {
		throw new NshHostError("INVALID_ARGS", "回调地址缺少 code 或 error 参数");
	}
	if (expectedState && params.has("state")) {
		const states = params.getAll("state");
		if (states.length !== 1 || !timingSafeStringEqual(states[0] ?? "", expectedState)) {
			throw new NshHostError("INVALID_ARGS", "回调地址 state 参数与当前授权会话不匹配");
		}
	}
	return { search: checked.parsed.search };
}

export function sendPinnedLoopbackCallback(target: LoopbackTarget, search: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				hostname: "127.0.0.1",
				port: target.port,
				path: `${target.pathname}${search}`,
				method: "GET",
				headers: { Host: `${target.host}:${target.port}`, Connection: "close" },
			},
			(res) => {
				res.resume();
				res.once("end", () => resolve());
				res.once("error", () => resolve());
			},
		);
		req.setTimeout(LOOPBACK_RELAY_TIMEOUT_MS, () => req.destroy(new Error("Loopback callback timeout")));
		req.once("error", () =>
			reject(new NshHostError("AUTH_FAILED", "本地回调服务未响应，请重试或切换「手动授权码模式」")),
		);
		req.end();
	});
}
