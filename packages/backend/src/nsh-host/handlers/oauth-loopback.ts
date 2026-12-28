import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { NshHostError } from "../types";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_URL_LENGTH = 4096;
const MAX_HEADER_SIZE = 8192;
const MAX_CONNECTIONS = 16;
const SOCKET_IDLE_TIMEOUT_MS = 5_000;
const RAW_PATH_UNSAFE_RE = /\\|%2f|%5c|(?:^|\/)\.\.(?:\/|$)/i;
const SECURITY_HEADERS: Record<string, string> = {
	"Content-Type": "text/html; charset=utf-8",
	"Content-Security-Policy": "default-src 'none'",
	"X-Content-Type-Options": "nosniff",
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
	Connection: "close",
};

const page = (h: string, p: string) =>
	`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Drone OAuth</title></head><body><h1>${h}</h1><p>${p}</p></body></html>`;
const HTML_OK = page(
	"授权已完成 / Authorization Complete",
	"可关闭此标签页并返回 Drone。You may close this tab and return to Drone.",
);
const HTML_BAD = page(
	"授权校验未通过 / Authorization Rejected",
	"回调参数无效或已过期，请返回 Drone 重试。Invalid or expired callback.",
);
const HTML_404 = page("路径无效 / Not Found", "请使用 Drone 发起的授权链接完成登录。");
const HTML_405 = page("请求方式不支持 / Method Not Allowed", "仅支持 GET 回调请求。");
const HTML_409 = page("回调已处理 / Callback Already Handled", "本次授权会话已结束，请返回 Drone 查看状态。");

export interface OAuthLoopbackOptions {
	readonly timeoutMs?: number;
	readonly expectedState?: string;
}

export interface OAuthLoopbackHandle {
	readonly redirectUri: string;
	readonly port: number;
	readonly path: string;
	setExpectedState(state: string | null | undefined): void;
	waitForCallback(signal?: AbortSignal): Promise<string>;
	close(): Promise<void>;
}

export interface AuthorizeConnectorDeps {
	readonly id: unknown;
	readonly authorize: (
		id: unknown,
		open: (url: string) => Promise<void>,
		prompt: (signal: AbortSignal) => Promise<string | undefined>,
		options?: { redirectUri?: string; manualOnly?: boolean },
	) => Promise<void>;
	readonly openBrowser: (url: string) => Promise<void>;
	readonly manualPrompt: (signal: AbortSignal) => Promise<string | undefined>;
	readonly startLoopback?: (options?: OAuthLoopbackOptions) => Promise<OAuthLoopbackHandle>;
	readonly timeoutMs?: number;
	readonly remoteHeadless?: boolean;
}

interface LoopbackState {
	readonly callbackPath: string;
	expectedState: string | null;
	settled: boolean;
	closed: boolean;
	boundPort: number;
	resolve: (url: string) => void;
	reject: (err: Error) => void;
	close: () => Promise<void>;
}

function safeEqual(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function sendHtml(res: ServerResponse, status: number, html: string, onFlushed?: () => void): void {
	res.writeHead(status, { ...SECURITY_HEADERS, "Content-Length": Buffer.byteLength(html, "utf8") });
	if (!onFlushed) {
		res.end(html);
		return;
	}
	let done = false;
	const notify = () => {
		if (done) return;
		done = true;
		onFlushed();
	};
	res.once("close", notify);
	res.once("error", notify);
	res.end(html, notify);
}

const isLoopbackPeer = (addr: string | undefined): boolean =>
	addr === "127.0.0.1" || addr === "::ffff:127.0.0.1" || addr === "::1";

function hasCleanHostAndNoForwarded(rawHeaders: readonly string[]): boolean {
	let hostCount = 0;
	for (let i = 0; i < rawHeaders.length; i += 2) {
		const name = (rawHeaders[i] ?? "").toLowerCase();
		if (name === "host") hostCount += 1;
		if (name === "forwarded" || name.startsWith("x-forwarded-")) return false;
	}
	return hostCount === 1;
}

function parseLoopbackUrl(req: IncomingMessage, boundPort: number): { url: URL; rawPath: string } | null {
	if (!isLoopbackPeer(req.socket.remoteAddress)) return null;
	if (!hasCleanHostAndNoForwarded(req.rawHeaders)) return null;
	const expectedOrigin = `http://127.0.0.1:${boundPort}`;
	const expectedHost = `127.0.0.1:${boundPort}`;
	if (typeof req.headers.host !== "string" || req.headers.host !== expectedHost) return null;
	const rawUrl = req.url ?? "";
	if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.length > MAX_URL_LENGTH) return null;
	const rawPath = rawUrl.split("?")[0] ?? "";
	if (!rawPath || rawPath.includes("#") || RAW_PATH_UNSAFE_RE.test(rawPath)) return null;
	try {
		const url = new URL(rawUrl, expectedOrigin);
		return url.origin === expectedOrigin ? { url, rawPath } : null;
	} catch {
		return null;
	}
}

function handleLoopbackRequest(state: LoopbackState, req: IncomingMessage, res: ServerResponse): void {
	if (req.method !== "GET") {
		sendHtml(res, 405, HTML_405);
		return;
	}
	const parsedReq = parseLoopbackUrl(req, state.boundPort);
	if (!parsedReq) {
		sendHtml(res, 400, HTML_BAD);
		return;
	}
	const { url: parsed, rawPath } = parsedReq;
	if (!safeEqual(rawPath, state.callbackPath) || !safeEqual(parsed.pathname, state.callbackPath)) {
		sendHtml(res, 404, HTML_404);
		return;
	}
	if (state.settled) {
		sendHtml(res, 409, HTML_409);
		return;
	}
	const states = parsed.searchParams.getAll("state");
	if (states.length > 1 || (state.expectedState && !safeEqual(states[0] ?? "", state.expectedState))) {
		sendHtml(res, 400, HTML_BAD);
		return;
	}
	if (parsed.searchParams.has("error")) {
		state.settled = true;
		sendHtml(res, 400, HTML_BAD, () => {
			state.reject(new NshHostError("AUTH_FAILED", "OAuth authorization failed"));
			void state.close();
		});
		return;
	}
	const codes = parsed.searchParams.getAll("code");
	if (codes.length !== 1 || !codes[0]?.trim()) {
		sendHtml(res, 400, HTML_BAD);
		return;
	}
	state.settled = true;
	const fullUrl = parsed.href;
	sendHtml(res, 200, HTML_OK, () => {
		state.resolve(fullUrl);
		void state.close();
	});
}

function waitWithSignal(
	callbackPromise: Promise<string>,
	state: LoopbackState,
	signal?: AbortSignal,
): Promise<string> {
	if (signal?.aborted || state.closed) {
		void state.close();
		return Promise.reject(new NshHostError("CANCELLED", "OAuth loopback cancelled"));
	}
	if (!signal) return callbackPromise;
	return new Promise<string>((resolve, reject) => {
		const onAbort = () => {
			void state.close();
			reject(new NshHostError("CANCELLED", "OAuth loopback cancelled"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		callbackPromise.then(
			(url) => {
				signal.removeEventListener("abort", onAbort);
				resolve(url);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

async function bindLoopbackServer(server: ReturnType<typeof createServer>): Promise<number> {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address() as AddressInfo | null;
	if (address?.address !== "127.0.0.1" || address.port <= 0) {
		throw new NshHostError("AUTH_FAILED", "Failed to bind 127.0.0.1 OAuth loopback port");
	}
	return address.port;
}

function createConfiguredLoopbackServer(state: LoopbackState, sockets: Set<Socket>) {
	const server = createServer({ maxHeaderSize: MAX_HEADER_SIZE }, (req, res) =>
		handleLoopbackRequest(state, req, res),
	);
	server.maxConnections = MAX_CONNECTIONS;
	server.requestTimeout = 10_000;
	server.headersTimeout = 5_000;
	server.keepAliveTimeout = 1_000;
	server.on("connection", (socket: Socket) => {
		sockets.add(socket);
		socket.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => socket.destroy());
		socket.once("close", () => sockets.delete(socket));
	});
	return server;
}

export async function startOAuthLoopbackServer(
	options: OAuthLoopbackOptions = {},
): Promise<OAuthLoopbackHandle> {
	const timeoutMs =
		typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
			? Math.min(Math.floor(options.timeoutMs), MAX_TIMEOUT_MS)
			: DEFAULT_TIMEOUT_MS;
	const sockets = new Set<Socket>();
	let closePromise: Promise<void> | null = null;
	const state: LoopbackState = {
		callbackPath: `/oauth/callback/${randomBytes(16).toString("hex")}`,
		expectedState: options.expectedState?.trim() || null,
		settled: false,
		closed: false,
		boundPort: 0,
		resolve: () => undefined,
		reject: () => undefined,
		close: () => close(),
	};
	const callbackPromise = new Promise<string>((resolve, reject) => {
		state.resolve = resolve;
		state.reject = reject;
	});
	callbackPromise.catch(() => undefined);

	const server = createConfiguredLoopbackServer(state, sockets);
	const timer = setTimeout(() => {
		if (state.settled) return;
		state.settled = true;
		state.reject(new NshHostError("AUTH_TIMEOUT", "OAuth loopback timed out"));
		void close();
	}, timeoutMs);
	timer.unref();

	const close = (): Promise<void> => {
		if (closePromise) return closePromise;
		state.closed = true;
		clearTimeout(timer);
		if (!state.settled) {
			state.settled = true;
			state.reject(new NshHostError("CANCELLED", "OAuth loopback closed"));
		}
		closePromise = new Promise<void>((resolve) => {
			for (const sock of sockets) sock.destroy();
			sockets.clear();
			server.closeAllConnections?.();
			server.close(() => resolve());
		});
		return closePromise;
	};

	try {
		state.boundPort = await bindLoopbackServer(server);
	} catch (err) {
		await close();
		throw err;
	}
	return {
		redirectUri: `http://127.0.0.1:${state.boundPort}${state.callbackPath}`,
		port: state.boundPort,
		path: state.callbackPath,
		setExpectedState: (next) => {
			state.expectedState = next?.trim() || null;
		},
		waitForCallback: (signal) => waitWithSignal(callbackPromise, state, signal),
		close,
	};
}

function isRemoteHeadlessEnvironment(): boolean {
	return (
		process.env.DRONE_OAUTH_MANUAL_ONLY === "1" ||
		Boolean(process.env.SSH_CONNECTION && !process.env.DISPLAY && process.platform !== "darwin")
	);
}

export async function authorizeConnectorWithLoopback(deps: AuthorizeConnectorDeps): Promise<void> {
	if (deps.remoteHeadless ?? isRemoteHeadlessEnvironment()) {
		await deps.authorize(deps.id, deps.openBrowser, deps.manualPrompt, { manualOnly: true });
		return;
	}
	let loopback: OAuthLoopbackHandle | null = null;
	try {
		loopback = await (deps.startLoopback ?? startOAuthLoopbackServer)({ timeoutMs: deps.timeoutMs });
	} catch {
		await deps.authorize(deps.id, deps.openBrowser, deps.manualPrompt, { manualOnly: true });
		return;
	}
	try {
		await deps.authorize(
			deps.id,
			async (url) => {
				try {
					const st = new URL(url).searchParams.get("state");
					if (st) loopback?.setExpectedState(st);
				} catch {
					// openBrowser validates the URL.
				}
				await deps.openBrowser(url);
			},
			async (signal) => {
				try {
					return await loopback.waitForCallback(signal);
				} catch (err) {
					if (signal.aborted) return undefined;
					if (err instanceof NshHostError && err.code === "AUTH_FAILED") throw err;
					return deps.manualPrompt(signal);
				}
			},
			{ redirectUri: loopback.redirectUri },
		);
	} finally {
		await loopback.close();
	}
}
