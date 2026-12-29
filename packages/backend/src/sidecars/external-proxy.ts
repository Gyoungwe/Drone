import type { IncomingMessage, ServerResponse } from "node:http";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import { NshHostError } from "../nsh-host/types";
import { buildSecurityHeaders } from "./asset-policy";
import type { ExternalSidecarServerInfo } from "./external-runner";
import { rewriteAndAssertExternalSidecarHtml } from "./html-rewriter";

const MAX_UP_BYTES = 10 * 1024 * 1024;
const DEFAULT_PROXY_TIMEOUT_MS = 30_000;
const STRIP_RAW =
	"host,cookie,authorization,forwarded,connection,keep-alive,transfer-encoding,content-length,x-drone-csrf,x-drone-instance,x-sidecar-token";
const STRIP_HDRS = new Set(STRIP_RAW.split(","));

async function readBoundedResponse(upRes: Response, maxBytes: number): Promise<Buffer> {
	const cl = Number(upRes.headers.get("content-length"));
	if (Number.isFinite(cl) && cl > maxBytes)
		throw new NshHostError("PAYLOAD_TOO_LARGE", "Upstream response >10 MiB");
	if (!upRes.body) return Buffer.alloc(0);
	const reader = upRes.body.getReader();
	const chunks: Buffer[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return Buffer.concat(chunks, total);
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new NshHostError("PAYLOAD_TOO_LARGE", "Upstream response >10 MiB");
			}
			chunks.push(Buffer.from(value));
		}
	} finally {
		reader.releaseLock();
	}
}

async function fetchUpstreamBounded(
	targetUrl: URL,
	init: RequestInit,
	req: IncomingMessage,
	res: ServerResponse,
	timeoutMs: number,
): Promise<{ readonly upRes: Response; readonly body: Buffer }> {
	const ctrl = new AbortController();
	const timer = setTimeout(
		() => ctrl.abort(new NshHostError("TIMEOUT", "Upstream sidecar timed out")),
		Math.max(50, timeoutMs),
	);
	timer.unref?.();
	const onClose = () => !res.writableEnded && ctrl.abort(new Error("client_disconnected"));
	req.once("close", onClose);
	try {
		const upRes = await fetch(targetUrl, { ...init, signal: ctrl.signal });
		return { upRes, body: await readBoundedResponse(upRes, MAX_UP_BYTES) };
	} catch (err) {
		if (ctrl.signal.aborted && ctrl.signal.reason instanceof NshHostError) throw ctrl.signal.reason;
		if (err instanceof NshHostError) throw err;
		throw new NshHostError("UPSTREAM_ERROR", err instanceof Error ? err.message : "Upstream sidecar failed");
	} finally {
		clearTimeout(timer);
		req.off("close", onClose);
	}
}

export async function proxyExternalSidecarRequest(
	up: ExternalSidecarServerInfo,
	req: IncomingMessage,
	res: ServerResponse,
	opts: {
		readonly nonce: string;
		readonly csrfToken: string;
		readonly rawBody?: Buffer;
		readonly timeoutMs?: number;
	},
): Promise<void> {
	const reqPath = req.url ?? "/";
	if (
		!reqPath.startsWith("/") ||
		reqPath.startsWith("//") ||
		hasControlChar(reqPath, { includeLineSeparators: true })
	) {
		throw new NshHostError("INVALID_PATH", "Invalid upstream request path");
	}
	const targetUrl = new URL(reqPath, `http://127.0.0.1:${up.port}`);
	if (targetUrl.hostname !== "127.0.0.1" || targetUrl.port !== String(up.port)) {
		throw new NshHostError("FORBIDDEN", "Upstream request target escapes loopback sidecar");
	}
	const headers: Record<string, string> = { "x-sidecar-token": up.token };
	for (const [k, v] of Object.entries(req.headers)) {
		const l = k.toLowerCase();
		if (!STRIP_HDRS.has(l) && !l.startsWith("x-forwarded-") && typeof v === "string") headers[l] = v;
	}
	const m = (req.method ?? "GET").toUpperCase();
	const bodyInit =
		opts.rawBody?.length && m !== "GET" && m !== "HEAD" ? new Uint8Array(opts.rawBody) : undefined;
	const { upRes, body } = await fetchUpstreamBounded(
		targetUrl,
		{ method: m, headers, redirect: "manual", body: bodyInit },
		req,
		res,
		opts.timeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS,
	);
	const rawCt = (upRes.headers.get("content-type") ?? "application/octet-stream").trim();
	const ct = hasControlChar(rawCt, { includeLineSeparators: true }) ? "application/octet-stream" : rawCt;
	const sec = buildSecurityHeaders({ nonce: opts.nonce });
	if (/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/iu.test(ct)) {
		const rw = rewriteAndAssertExternalSidecarHtml(body.toString("utf8"), {
			nonce: opts.nonce,
			injectPreload: true,
		});
		res.writeHead(upRes.status, {
			...sec,
			"Content-Type": "text/html; charset=utf-8",
			"X-Drone-CSRF": opts.csrfToken,
		});
		res.end(rw.html);
		return;
	}
	const extra = /^image\/svg\+xml(?:\s*;|$)/iu.test(ct) ? { "Content-Disposition": "attachment" } : {};
	res.writeHead(upRes.status, { ...sec, "Content-Type": ct, ...extra });
	res.end(body);
}
