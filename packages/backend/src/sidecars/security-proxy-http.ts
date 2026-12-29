import type { IncomingMessage } from "node:http";
import { NshHostError } from "../nsh-host/types";
import { parseSafeJson } from "./viewers/citations-file-loader";

export const MAX_PROXY_JSON_BYTES = 16 * 1024;
export const MAX_PROXY_UPLOAD_BYTES = 14 * 1024 * 1024;

const BLOCKED_PATHS = ["/mcp", "/workspace-file", "/rpc"] as const;
const ERR_STATUS: Readonly<Record<string, number>> = {
	FORBIDDEN: 403,
	SECURITY_ERROR: 403,
	PAYLOAD_TOO_LARGE: 413,
	TIMEOUT: 504,
	NOT_FOUND: 404,
	REVISION_CONFLICT: 409,
	INVALID_ARGS: 400,
	INVALID_PATH: 400,
};

export const resolveProxyErrorStatus = (code: string, fallback: number): number =>
	ERR_STATUS[code] ?? fallback;

export const isLoopbackPeer = (addr: string | undefined): boolean =>
	addr === "127.0.0.1" || addr === "::ffff:127.0.0.1" || addr === "::1";

export const isBlockedProxyPath = (pathname: string): boolean => {
	const lower = pathname.toLowerCase();
	return BLOCKED_PATHS.some((x) => lower === x || lower.startsWith(`${x}/`));
};

export const readHeader = (req: IncomingMessage, key: string): string | undefined =>
	typeof req.headers[key] === "string" ? req.headers[key] : undefined;

export async function readRequestBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const c of req) {
		const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
		total += b.length;
		if (total > maxBytes) throw new NshHostError("PAYLOAD_TOO_LARGE", "Body too large");
		chunks.push(b);
	}
	return Buffer.concat(chunks, total);
}

export async function readRequestJson(
	req: IncomingMessage,
	maxBytes = MAX_PROXY_JSON_BYTES,
): Promise<Record<string, unknown>> {
	const text = (await readRequestBuffer(req, maxBytes)).toString("utf8").trim();
	if (!text) return {};
	try {
		const parsed = parseSafeJson(text, "body");
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not-obj");
		return parsed as Record<string, unknown>;
	} catch {
		throw new NshHostError("INVALID_ARGS", "Invalid JSON object body");
	}
}
