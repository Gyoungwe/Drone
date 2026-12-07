import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";

const MAX_PUSH_BODY_BYTES = 16 * 1024;
const PUSH_BASE64URL_RE = /^[A-Za-z0-9_-]{16,256}$/;

function decodeBase64UrlExact(value: string): Buffer | null {
	if (!PUSH_BASE64URL_RE.test(value)) return null;
	const decoded = Buffer.from(value, "base64url");
	return decoded.length > 0 && decoded.toString("base64url") === value ? decoded : null;
}

/** 校验 RFC 8291 客户端推送密钥：p256dh 须为 65 字节未压缩 P-256 公钥（0x04 开头），auth 须为 16 字节。 */
export function isValidPushKeys(p256dh: string, auth: string): boolean {
	const pub = decodeBase64UrlExact(p256dh);
	const secret = decodeBase64UrlExact(auth);
	return Boolean(pub && pub.length === 65 && pub[0] === 0x04 && secret && secret.length === 16);
}

/** 校验持久化的 VAPID P-256 密钥对字节长度。 */
export function isValidVapidKeys(publicKey: string, privateKey: string): boolean {
	const pub = decodeBase64UrlExact(publicKey);
	const priv = decodeBase64UrlExact(privateKey);
	return Boolean(pub && pub.length === 65 && pub[0] === 0x04 && priv && priv.length === 32);
}

export interface SubscribeInput {
	endpoint: string;
	keys: {
		p256dh: string;
		auth: string;
	};
}

export type SubscribeResult = { ok: true } | { ok: false; status: number; error: string };

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number): boolean {
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
	if (a === 192 && b === 168) return true;
	if (a === 198 && (b === 18 || b === 19)) return true;
	if (a === 198 && b === 51 && c === 100) return true;
	if (a === 203 && b === 0 && c === 113) return true;
	return a >= 224;
}

function isPrivateOrReservedIpv4(host: string): boolean {
	const parts = host.split(".").map(Number);
	if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
	const [a, b, c] = parts;
	if (a === undefined || b === undefined || c === undefined) return true;
	return isPrivateOrReservedIpv4Octets(a, b, c);
}

function expandIpv6Groups(raw: string): number[] | null {
	let normalized = raw.toLowerCase();
	const v4Match = /:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
	if (v4Match?.[1]) {
		const octets = v4Match[1].split(".").map(Number);
		if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
		const [a, b, c, d] = octets as [number, number, number, number];
		normalized = `${normalized.slice(0, v4Match.index)}:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
	}
	const halves = normalized.split("::");
	if (halves.length > 2) return null;
	const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
	const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
	const missing = 8 - left.length - right.length;
	if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return null;
	const parts = halves.length === 2 ? [...left, ...Array<string>(missing).fill("0"), ...right] : left;
	if (parts.length !== 8) return null;
	const groups: number[] = [];
	for (const part of parts) {
		if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
		groups.push(Number.parseInt(part, 16));
	}
	return groups;
}

function isEmbeddedIpv4Private(hi: number, lo: number): boolean {
	return isPrivateOrReservedIpv4Octets((hi >> 8) & 255, hi & 255, (lo >> 8) & 255);
}

function isPrivateOrReservedIpv6(host: string): boolean {
	const g = expandIpv6Groups(host);
	if (!g) return true;
	const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
		number,
		number,
		number,
		number,
		number,
		number,
		number,
		number,
	];
	const firstSixZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
	if (firstSixZero && g6 === 0 && (g7 === 0 || g7 === 1)) return true; // :: / ::1
	if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
	if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true; // fe80::/10, fec0::/10
	if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
	if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 discard
	if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentation
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff)
		return isEmbeddedIpv4Private(g6, g7); // ::ffff:0:0/96 IPv4-mapped
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0)
		return isEmbeddedIpv4Private(g6, g7); // ::ffff:0:0:0/96 IPv4-translated
	if (firstSixZero) return isEmbeddedIpv4Private(g6, g7); // ::/96 deprecated IPv4-compatible
	if (g0 === 0x0064 && g1 === 0xff9b && (g2 === 0 || g2 === 1)) return isEmbeddedIpv4Private(g6, g7); // NAT64
	if (g0 === 0x2002) return isEmbeddedIpv4Private(g1, g2); // 6to4
	if (g0 === 0x2001 && g1 === 0) return isEmbeddedIpv4Private(g6 ^ 0xffff, g7 ^ 0xffff); // Teredo
	return false;
}

/** 严格 SSRF 校验：仅允许公网 HTTPS 推送端点，拒绝回环/私网/链路本地/.local 及含凭据 URL。 */
export function validatePushEndpoint(endpoint: string): string | null {
	if (typeof endpoint !== "string" || endpoint.length < 12 || endpoint.length > 2048) return null;
	let parsed: URL;
	try {
		parsed = new URL(endpoint);
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
	const rawHost = parsed.hostname
		.replaceAll(/^\[|\]$/g, "")
		.replace(/\.+$/, "")
		.toLowerCase();
	if (!rawHost) return null;
	if (
		rawHost === "localhost" ||
		rawHost.endsWith(".localhost") ||
		rawHost.endsWith(".local") ||
		rawHost.endsWith(".internal")
	) {
		return null;
	}
	const ipKind = isIP(rawHost);
	if (ipKind === 4 && isPrivateOrReservedIpv4(rawHost)) return null;
	if (ipKind === 6 && isPrivateOrReservedIpv6(rawHost)) return null;
	return parsed.toString();
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
	});
	res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > MAX_PUSH_BODY_BYTES) return null;
		chunks.push(buf);
	}
	try {
		const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function parseSubscribeBody(body: Record<string, unknown>): SubscribeInput | null {
	if (typeof body.endpoint !== "string" || !isRecord(body.keys)) return null;
	if (typeof body.keys.p256dh !== "string" || typeof body.keys.auth !== "string") return null;
	return { endpoint: body.endpoint, keys: { p256dh: body.keys.p256dh, auth: body.keys.auth } };
}

/** 处理鉴权后的 /mobile/push/* HTTP 端点。 */
export async function routeWebPushHttp(
	service: {
		getPublicKeyAsync: () => Promise<string>;
		subscribe: (deviceId: string, input: SubscribeInput) => Promise<SubscribeResult>;
		unsubscribe: (deviceId: string, endpoint: string) => Promise<boolean>;
	},
	req: IncomingMessage,
	res: ServerResponse,
	pathname: string,
	deviceId: string,
): Promise<void> {
	if (pathname === "/mobile/push/vapid-public-key") {
		if (req.method !== "GET") return sendJson(res, 405, { error: "method_not_allowed" });
		return sendJson(res, 200, { enabled: true, publicKey: await service.getPublicKeyAsync() });
	}
	if (pathname === "/mobile/push/subscribe") {
		if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
		const body = await readJsonBody(req);
		const input = body ? parseSubscribeBody(body) : null;
		if (!input) return sendJson(res, 400, { error: "invalid_payload" });
		const result = await service.subscribe(deviceId, input);
		return result.ok
			? sendJson(res, 200, { ok: true })
			: sendJson(res, result.status, { error: result.error });
	}
	if (pathname === "/mobile/push/unsubscribe") {
		if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
		const body = await readJsonBody(req);
		if (!body || typeof body.endpoint !== "string") return sendJson(res, 400, { error: "invalid_payload" });
		return sendJson(res, 200, { ok: true, removed: await service.unsubscribe(deviceId, body.endpoint) });
	}
	sendJson(res, 404, { error: "not_found" });
}
