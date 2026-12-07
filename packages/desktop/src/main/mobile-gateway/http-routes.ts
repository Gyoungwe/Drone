import { readFile, realpath, stat } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { contentTypeOf, type MobileAccessMode, type MobileLinkChannels } from "@drone/shared";
import { handleHtmlPreviewRequest } from "../html-preview-protocol";
import { MobileFileAccessError, resolveAuthorizedHtmlPreview, serveMobileFileRequest } from "./file-access";
import { isRemoteIpAllowed } from "./network";

const MAX_PAIR_BODY_BYTES = 16 * 1024;
const PAIR_RATE_LIMIT_MAX = 5;
const PAIR_RATE_LIMIT_WINDOW_MS = 60_000;
export const MOBILE_TOKEN_COOKIE = "drone_mobile_token";
const REMEMBER_COOKIE_MAX_AGE_SECONDS = 31_536_000;

export interface AuthenticatedMobileSession {
	deviceId: string;
	deviceName: string;
	accessMode: MobileAccessMode;
}

export interface PairRequestInput {
	otp: string;
	deviceName: string;
	platform: string;
	now: number;
}

export interface PairRequestResult {
	ok: true;
	deviceId: string;
	deviceToken: string;
	accessMode: MobileAccessMode;
}

export interface MobileHttpRouteDeps {
	pairWithOtp(input: PairRequestInput): Promise<PairRequestResult | { ok: false; error: string }>;
	authenticateToken(token: string): AuthenticatedMobileSession | null;
	getAllowedRoots(): Promise<string[]>;
	getChannels?: () => MobileLinkChannels;
	handlePushRoute?: (
		req: IncomingMessage,
		res: ServerResponse,
		pathname: string,
		deviceId: string,
	) => Promise<void>;
	staticDir?: string;
	devRendererUrl?: string;
	now?: () => number;
}

function sendJson(
	res: ServerResponse,
	status: number,
	body: unknown,
	extraHeaders?: Record<string, string>,
): void {
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		...extraHeaders,
	});
	res.end(JSON.stringify(body));
}

function isSecureRequest(req: IncomingMessage): boolean {
	const proto = req.headers["x-forwarded-proto"];
	if (typeof proto === "string" && proto.split(",")[0]?.trim().toLowerCase() === "https") return true;
	return "encrypted" in req.socket && Boolean((req.socket as { encrypted?: unknown }).encrypted);
}

function buildTokenCookieHeader(req: IncomingMessage, token: string, maxAgeSeconds: number): string {
	const secure = isSecureRequest(req) ? "; Secure" : "";
	return `${MOBILE_TOKEN_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Strict${secure}`;
}

/** 校验请求 Origin 头是否与网关 Host 严格同源（防止跨端口/跨站 CSWSH 与 Cookie 越权）。 */
export function isSameOriginHeader(origin: string, host: string | undefined): boolean {
	if (!host || /[\s/@\\]/.test(host)) return false;
	try {
		const parsed = new URL(origin);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
		const expected = new URL(`${parsed.protocol}//${host}`);
		return parsed.host.toLowerCase() === expected.host.toLowerCase();
	} catch {
		return false;
	}
}

/** 仅在严格同源请求下提取移动端长效 Cookie 令牌，拒绝跨站及同站异端口请求。 */
export function extractSameOriginMobileCookie(req: IncomingMessage): string {
	const origin = req.headers.origin;
	if (typeof origin === "string" && !isSameOriginHeader(origin, req.headers.host)) return "";
	const fetchSite = req.headers["sec-fetch-site"];
	if (typeof fetchSite === "string" && fetchSite !== "same-origin" && fetchSite !== "none") return "";
	return extractMobileTokenCookie(req.headers.cookie);
}

/** 从 HTTP Cookie 请求头中提取移动端长效设备令牌。 */
export function extractMobileTokenCookie(cookieHeader: string | undefined): string {
	if (!cookieHeader) return "";
	for (const part of cookieHeader.split(";")) {
		const idx = part.indexOf("=");
		if (idx <= 0 || part.slice(0, idx).trim() !== MOBILE_TOKEN_COOKIE) continue;
		try {
			return decodeURIComponent(part.slice(idx + 1).trim());
		} catch {
			return "";
		}
	}
	return "";
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
	const origin = req.headers.origin;
	if (!origin) return;
	if (
		origin === "capacitor://localhost" ||
		origin === "ionic://localhost" ||
		/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin)
	) {
		res.setHeader("access-control-allow-origin", origin);
		res.setHeader("access-control-allow-headers", "authorization, content-type");
		res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
	}
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > MAX_PAIR_BODY_BYTES) return null;
		chunks.push(buf);
	}
	try {
		const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function extractBearerToken(req: IncomingMessage): string {
	const auth = req.headers.authorization;
	if (typeof auth !== "string") return "";
	const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
	return match?.[1] ?? "";
}

async function handleHtmlPreviewProxy(
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
	getAllowedRoots: () => Promise<string[]>,
): Promise<void> {
	if (req.method !== "GET") {
		sendJson(res, 405, { error: "method_not_allowed" });
		return;
	}
	const prefix = "/mobile/html-preview/";
	const rest = url.pathname.slice(prefix.length);
	const slash = rest.indexOf("/");
	if (slash <= 0) {
		sendJson(res, 400, { error: "invalid_preview_path" });
		return;
	}
	const token = rest.slice(0, slash);
	const filePart = rest.slice(slash + 1);
	try {
		await resolveAuthorizedHtmlPreview(token, filePart, getAllowedRoots);
	} catch (error) {
		const status = error instanceof MobileFileAccessError ? error.status : 403;
		sendJson(res, status, { error: error instanceof Error ? error.message : "forbidden" });
		return;
	}
	const response = await handleHtmlPreviewRequest(
		new Request(`drone-html://${token}/${filePart}${url.search}`, { method: "GET" }),
	);
	const headers: Record<string, string> = {};
	response.headers.forEach((value, key) => {
		headers[key] =
			key.toLowerCase() === "content-security-policy" ? value.replaceAll("drone-html:", "'self'") : value;
	});
	const body = Buffer.from(await response.arrayBuffer());
	res.writeHead(response.status, headers);
	res.end(body);
}

async function serveStaticFile(res: ServerResponse, staticDir: string, pathname: string): Promise<void> {
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname).replace(/^\/+/, "");
	} catch {
		sendJson(res, 400, { error: "invalid_path" });
		return;
	}
	const root = await realpath(staticDir).catch(() => null);
	if (!root) {
		sendJson(res, 503, { error: "renderer_assets_unavailable" });
		return;
	}
	const tryPaths = decoded ? [resolve(root, decoded), join(root, "index.html")] : [join(root, "index.html")];
	for (const candidate of tryPaths) {
		const real = await realpath(candidate).catch(() => null);
		if (!real) continue;
		const rel = relative(root, real);
		if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
		const info = await stat(real).catch(() => null);
		if (!info?.isFile()) continue;
		const content = await readFile(real);
		const mime =
			extname(real).toLowerCase() === ".map" ? "application/json; charset=utf-8" : contentTypeOf(real);
		const isNoCacheAsset = mime.startsWith("text/html") || decoded === "sw.js";
		res.writeHead(200, {
			"content-type": mime,
			"content-length": String(content.length),
			"cache-control": isNoCacheAsset ? "no-store" : "public, max-age=300",
		});
		res.end(content);
		return;
	}
	sendJson(res, 404, { error: "not_found" });
}

function proxyToDevServer(req: IncomingMessage, res: ServerResponse, url: URL, devUrl: string): void {
	const devOrigin = new URL(devUrl);
	const target = new URL(`${url.pathname}${url.search}`, devOrigin);
	if (target.origin !== devOrigin.origin) {
		sendJson(res, 400, { error: "invalid_request_url" });
		return;
	}
	const proxyReq = httpRequest(
		target,
		{
			method: req.method,
			headers: { ...req.headers, host: devOrigin.host },
		},
		(proxyRes) => {
			res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
			proxyRes.pipe(res);
		},
	);
	proxyReq.on("error", () => {
		if (!res.headersSent) sendJson(res, 502, { error: "dev_renderer_unreachable" });
	});
	req.pipe(proxyReq);
}

function parseSafeRequestUrl(rawUrl: string | undefined): URL | null {
	const value = rawUrl ?? "/";
	if (!value.startsWith("/") || value.startsWith("//")) return null;
	try {
		return new URL(value, "http://127.0.0.1");
	} catch {
		return null;
	}
}

function createPairHandler(deps: MobileHttpRouteDeps) {
	const rateBuckets = new Map<string, number[]>();
	const nowFn = deps.now ?? (() => Date.now());

	return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		if (req.method !== "POST") {
			sendJson(res, 405, { error: "method_not_allowed" });
			return;
		}
		const now = nowFn();
		if (rateBuckets.size > 256) {
			for (const [ip, timestamps] of rateBuckets) {
				if (timestamps.every((ts) => now - ts >= PAIR_RATE_LIMIT_WINDOW_MS)) rateBuckets.delete(ip);
			}
		}
		const remoteIp = req.socket.remoteAddress ?? "unknown";
		const bucket = (rateBuckets.get(remoteIp) ?? []).filter((ts) => now - ts < PAIR_RATE_LIMIT_WINDOW_MS);
		if (bucket.length >= PAIR_RATE_LIMIT_MAX) {
			rateBuckets.set(remoteIp, bucket);
			sendJson(res, 429, { error: "rate_limited" });
			return;
		}
		bucket.push(now);
		rateBuckets.set(remoteIp, bucket);
		const body = await readJsonBody(req);
		if (!body || typeof body.otp !== "string") {
			sendJson(res, 400, { error: "invalid_payload" });
			return;
		}
		const result = await deps.pairWithOtp({
			otp: body.otp,
			deviceName: typeof body.deviceName === "string" ? body.deviceName : "Mobile Device",
			platform: typeof body.platform === "string" ? body.platform : "mobile",
			now,
		});
		if (!result.ok) {
			sendJson(res, 401, { error: result.error });
			return;
		}
		const remember = body.remember !== false;
		const cookieHeader = remember
			? buildTokenCookieHeader(req, result.deviceToken, REMEMBER_COOKIE_MAX_AGE_SECONDS)
			: buildTokenCookieHeader(req, "", 0);
		sendJson(
			res,
			200,
			{
				deviceId: result.deviceId,
				deviceToken: result.deviceToken,
				accessMode: result.accessMode,
			},
			{ "set-cookie": cookieHeader },
		);
	};
}

function handleSessionProbe(req: IncomingMessage, res: ServerResponse, deps: MobileHttpRouteDeps): void {
	if (req.method !== "GET") {
		sendJson(res, 405, { error: "method_not_allowed" });
		return;
	}
	const bearer = extractBearerToken(req);
	const cookieToken = bearer ? "" : extractSameOriginMobileCookie(req);
	const token = bearer || cookieToken;
	if (!token) {
		sendJson(res, 401, { ok: false, error: "unauthorized" });
		return;
	}
	const session = deps.authenticateToken(token);
	if (!session) {
		const clearHeaders = cookieToken ? { "set-cookie": buildTokenCookieHeader(req, "", 0) } : undefined;
		sendJson(res, 401, { ok: false, error: "unauthorized" }, clearHeaders);
		return;
	}
	sendJson(res, 200, { ok: true, ...session });
}

/** 创建 Mobile Gateway HTTP 路由处理器（配对、限流、文件流、HTML 预览桥接与前端托管/反代）。 */
export function createMobileHttpHandler(deps: MobileHttpRouteDeps) {
	const handlePair = createPairHandler(deps);

	return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		if (deps.getChannels && !isRemoteIpAllowed(req.socket.remoteAddress, deps.getChannels()))
			return sendJson(res, 403, { error: "channel_disabled" });
		applyCorsHeaders(req, res);
		if (req.method === "OPTIONS") {
			res.writeHead(204);
			res.end();
			return;
		}
		const url = parseSafeRequestUrl(req.url);
		if (!url) return sendJson(res, 400, { error: "invalid_request_url" });
		if (url.pathname === "/mobile/pair") return handlePair(req, res);
		if (url.pathname === "/mobile/session") return handleSessionProbe(req, res, deps);
		if (url.pathname.startsWith("/mobile/push/") && deps.handlePushRoute) {
			const token = extractBearerToken(req) || extractSameOriginMobileCookie(req);
			const session = token ? deps.authenticateToken(token) : null;
			if (!session) return sendJson(res, 401, { error: "unauthorized" });
			return deps.handlePushRoute(req, res, url.pathname, session.deviceId);
		}
		if (url.pathname === "/mobile/files") {
			if (req.method !== "GET") return sendJson(res, 405, { error: "method_not_allowed" });
			const token = extractBearerToken(req) || extractSameOriginMobileCookie(req);
			if (!token || !deps.authenticateToken(token)) return sendJson(res, 401, { error: "unauthorized" });
			return serveMobileFileRequest(req, res, url, deps.getAllowedRoots);
		}
		if (url.pathname.startsWith("/mobile/html-preview/"))
			return handleHtmlPreviewProxy(req, res, url, deps.getAllowedRoots);
		if (deps.devRendererUrl) return proxyToDevServer(req, res, url, deps.devRendererUrl);
		if (deps.staticDir) return serveStaticFile(res, deps.staticDir, url.pathname);
		sendJson(res, 404, { error: "not_found" });
	};
}
