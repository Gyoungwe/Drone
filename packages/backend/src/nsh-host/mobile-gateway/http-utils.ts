import type { IncomingMessage, ServerResponse } from "node:http";
import { NshHostError } from "../types";

export const MAX_BODY_BYTES = 1024 * 1024;
export const SSE_HEARTBEAT_MS = 15_000;
export const LAST_SEEN_THROTTLE_MS = 15_000;

export const FORWARDED_EVENT_TYPES: ReadonlySet<string> = new Set([
	"stream_delta",
	"tool_stage",
	"permission_request",
	"permission_resolved",
	"ask_request",
	"ask_resolved",
	"session_update",
	"access_mode",
]);

export function sendJson(
	res: ServerResponse,
	status: number,
	body: unknown,
	extraHeaders?: Record<string, string>,
): void {
	const data = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
		...extraHeaders,
	});
	res.end(data);
}

export function sendHtml(res: ServerResponse, html: string): void {
	res.writeHead(200, {
		"Content-Type": "text/html; charset=utf-8",
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options": "DENY",
		"Referrer-Policy": "no-referrer",
	});
	res.end(html);
}

export async function readJsonBody(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		total += buf.length;
		if (total > MAX_BODY_BYTES) throw new NshHostError("PAYLOAD_TOO_LARGE", "Request body too large");
		chunks.push(buf);
	}
	const raw = Buffer.concat(chunks).toString("utf8").trim();
	if (!raw) return {};
	try {
		return JSON.parse(raw) as unknown;
	} catch {
		throw new NshHostError("INVALID_JSON", "Malformed JSON body");
	}
}

export function clientIp(req: IncomingMessage): string {
	return req.socket.remoteAddress || "unknown";
}
