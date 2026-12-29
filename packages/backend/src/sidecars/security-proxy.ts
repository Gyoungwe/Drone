import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { PluginViewerKind } from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError } from "../nsh-host/types";
import type { ArtifactAccessRegistry } from "./artifact-access";
import { type ApprovedCdnOrigin, buildSecurityHeaders, generateCspNonce } from "./asset-policy";
import { type ExternalSidecarServerInfo, proxyExternalSidecarRequest } from "./external-runner";
import * as pb from "./preload-bridge";
import { type BootstrapTicketPayload, SessionTicketStore, timingSafeEqualUtf8 } from "./session-ticket";
import { parseSafeJson } from "./viewers/citations-file-loader";
import { OFFLINE_PDFJS_ROUTE_PREFIX, tryServeOfflinePdfjsRoute } from "./viewers/offline-pdfjs-assets";
import { renderBootstrapHtml, renderViewerHtml } from "./viewers/viewer-html";
import type { ViewerStateEvent } from "./viewers/viewer-state";

const [MAX_JSON_BYTES, MAX_UPLOAD_BYTES] = [16 * 1024, 14 * 1024 * 1024];
const BLOCKED = ["/mcp", "/workspace-file", "/rpc"] as const;
const MUTATING = new Set(["POST", "PUT", "DELETE", "PATCH"]);
const errStatus = (c: string, fb: number) =>
	c === "FORBIDDEN" || c === "SECURITY_ERROR"
		? 403
		: c === "PAYLOAD_TOO_LARGE"
			? 413
			: c === "NOT_FOUND"
				? 404
				: c === "REVISION_CONFLICT"
					? 409
					: c === "INVALID_ARGS" || c === "INVALID_PATH"
						? 400
						: fb;

export interface SidecarProxyOptions {
	readonly instanceId: string;
	readonly viewId: PluginViewerKind;
	readonly projectCwd?: string;
	readonly theme?: pb.SidecarThemeTokens;
	readonly externalCdns?: readonly ApprovedCdnOrigin[];
	readonly externalUpstream?: ExternalSidecarServerInfo;
	readonly artifactRegistry: ArtifactAccessRegistry;
	readonly getState: () => unknown;
	readonly onMutate?: (p: Readonly<Record<string, unknown>>) => Promise<unknown> | unknown;
	readonly onUploadReferencePdf?: (p: Readonly<Record<string, unknown>>) => Promise<unknown> | unknown;
	readonly onExportCsv?: () => string | null;
	readonly onExportXlsx?: () => Buffer | null;
	readonly onReviewMessage?: (p: pb.StructuredReviewPayload) => void;
	readonly subscribeEvents?: (l: (ev: ViewerStateEvent) => void) => () => void;
	readonly now?: () => number;
}

const isLoopback = (a: string | undefined) => a === "127.0.0.1" || a === "::ffff:127.0.0.1" || a === "::1";
const isBlocked = (p: string) =>
	BLOCKED.some((x) => p.toLowerCase() === x || p.toLowerCase().startsWith(`${x}/`));
const hdr = (req: IncomingMessage, k: string) =>
	typeof req.headers[k] === "string" ? req.headers[k] : undefined;

async function readBuf(req: IncomingMessage, max: number): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const c of req) {
		const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
		total += b.length;
		if (total > max) throw new NshHostError("PAYLOAD_TOO_LARGE", "Body too large");
		chunks.push(b);
	}
	return Buffer.concat(chunks, total);
}

async function readJson(req: IncomingMessage, max = MAX_JSON_BYTES): Promise<Record<string, unknown>> {
	const text = (await readBuf(req, max)).toString("utf8").trim();
	if (!text) return {};
	try {
		const parsed = parseSafeJson(text, "body");
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not-obj");
		return parsed as Record<string, unknown>;
	} catch {
		throw new NshHostError("INVALID_ARGS", "Invalid JSON object body");
	}
}

export class SidecarSecurityProxy {
	readonly instanceId: string;
	readonly ticketStore: SessionTicketStore;
	private readonly options: SidecarProxyOptions;
	private readonly sseClients = new Set<ServerResponse>();
	private theme: pb.SidecarThemeTokens;
	private server: Server | null = null;
	private boundPort = 0;
	private unsub: (() => void) | null = null;

	constructor(options: SidecarProxyOptions) {
		[this.options, this.instanceId] = [options, options.instanceId];
		this.theme = options.theme ?? pb.buildSidecarThemeTokens("warm-alabaster");
		const cfg = { instanceId: options.instanceId, ...(options.now ? { now: options.now } : {}) };
		this.ticketStore = new SessionTicketStore(cfg);
	}
	get port() {
		return this.boundPort;
	}
	get expectedHost() {
		return `127.0.0.1:${this.boundPort}`;
	}
	get expectedOrigin() {
		return `http://127.0.0.1:${this.boundPort}`;
	}
	get bootstrapUrl() {
		return `${this.expectedOrigin}/bootstrap`;
	}
	get isListening() {
		return this.server !== null && this.boundPort > 0;
	}
	issueBootstrapTicket(ttlMs?: number): BootstrapTicketPayload {
		return this.ticketStore.issueBootstrapTicket(ttlMs);
	}
	updateTheme(theme: pb.SidecarThemeTokens): void {
		this.theme = theme;
	}

	async start(): Promise<{ readonly port: number; readonly origin: string; readonly bootstrapUrl: string }> {
		if (this.server)
			return { port: this.boundPort, origin: this.expectedOrigin, bootstrapUrl: this.bootstrapUrl };
		const server = createServer((req, res) => {
			void this.handleRequest(req, res).catch(() => {
				if (!res.headersSent) this.sendJson(res, 500, { error: "Internal proxy error" });
				else res.end();
			});
		});
		await new Promise<void>((res, rej) => {
			server.once("error", rej);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", rej);
				res();
			});
		});
		const addr = server.address() as AddressInfo | null;
		if (!addr || typeof addr.port !== "number") {
			server.close();
			throw new Error("Failed to bind SidecarSecurityProxy on 127.0.0.1:0");
		}
		[this.server, this.boundPort] = [server, addr.port];
		const onEv = (ev: ViewerStateEvent) => {
			const payload = `data: ${JSON.stringify(ev)}\n\n`;
			for (const c of this.sseClients) if (!c.writableEnded) c.write(payload);
		};
		this.unsub = this.options.subscribeEvents?.(onEv) ?? null;
		return { port: this.boundPort, origin: this.expectedOrigin, bootstrapUrl: this.bootstrapUrl };
	}

	async stop(): Promise<void> {
		this.ticketStore.revokeAll();
		this.unsub?.();
		this.unsub = null;
		for (const c of this.sseClients) c.end();
		this.sseClients.clear();
		const active = this.server;
		[this.server, this.boundPort] = [null, 0];
		if (!active) return;
		active.closeAllConnections?.();
		await new Promise<void>((res) => active.close(() => res()));
	}

	private secHeaders(nonce: string, ct: string, extra?: Record<string, string>) {
		const base = buildSecurityHeaders({ nonce, externalCdns: this.options.externalCdns });
		return { ...base, "Content-Type": ct, ...extra };
	}
	private sendJson(res: ServerResponse, status: number, body: unknown, extra?: Record<string, string>): void {
		res.writeHead(status, this.secHeaders(generateCspNonce(), "application/json; charset=utf-8", extra));
		res.end(JSON.stringify(body));
	}
	private sendErr(res: ServerResponse, err: unknown, fb = 400): void {
		const code =
			err instanceof NshHostError
				? err.code
				: err && typeof err === "object" && "code" in err
					? String(err.code)
					: "ERROR";
		const msg = err instanceof Error ? err.message : String(err);
		this.sendJson(res, errStatus(code, fb), { ok: false, errorCode: code, error: msg });
	}
	private verifyEnvelope(req: IncomingMessage): string | null {
		if (!isLoopback(req.socket.remoteAddress)) return "Non-loopback peer rejected";
		let [hc, oc, fwd] = [0, 0, false];
		for (let i = 0; i < req.rawHeaders.length; i += 2) {
			const n = (req.rawHeaders[i] ?? "").toLowerCase();
			if (n === "host") hc += 1;
			if (n === "origin") oc += 1;
			if (n === "forwarded" || n.startsWith("x-forwarded-")) fwd = true;
		}
		if (hc !== 1 || oc > 1 || fwd || req.headers.host !== this.expectedHost)
			return "Invalid Host/Origin/Forwarded";
		const ih = req.headers["x-drone-instance"];
		if (ih !== undefined && (typeof ih !== "string" || !timingSafeEqualUtf8(ih, this.instanceId)))
			return "Instance mismatch";
		return null;
	}
	private verifyOrigin(req: IncomingMessage, required: boolean): string | null {
		const fs = hdr(req, "sec-fetch-site")?.trim().toLowerCase();
		if (
			req.headers["sec-fetch-site"] !== undefined &&
			(required ? fs !== "same-origin" : fs === "cross-site")
		) {
			return "Cross-site Sec-Fetch-Site rejected";
		}
		const o = req.headers.origin;
		if (o === undefined) return required ? "Missing Origin header" : null;
		return o === this.expectedOrigin ? null : "Origin mismatch";
	}
	private async readJsonOrFail(req: IncomingMessage, res: ServerResponse, max = MAX_JSON_BYTES) {
		try {
			return await readJson(req, max);
		} catch (err) {
			this.sendErr(res, err, 400);
			return null;
		}
	}

	private async handleSessionExchange(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const oErr = this.verifyOrigin(req, true);
		if (oErr) return this.sendJson(res, 403, { error: oErr });
		const body = await this.readJsonOrFail(req, res);
		if (!body) return;
		const ticket = typeof body.ticket === "string" ? body.ticket : undefined;
		const csrf = typeof body.csrfToken === "string" ? body.csrfToken : undefined;
		const hCsrf = hdr(req, "x-drone-csrf");
		if (hCsrf !== undefined && csrf !== undefined && !timingSafeEqualUtf8(hCsrf, csrf)) {
			return this.sendJson(res, 403, { error: "CSRF header mismatch" });
		}
		const red = this.ticketStore.redeemBootstrapTicket(ticket, csrf ?? hCsrf);
		if (!red) return this.sendJson(res, 401, { error: "Invalid or expired bootstrap ticket" });
		this.sendJson(res, 200, { ok: true, instanceId: this.instanceId }, { "Set-Cookie": red.setCookieHeader });
	}

	private async forwardExt(
		req: IncomingMessage,
		res: ServerResponse,
		csrfToken: string,
		withBody: boolean,
	): Promise<void> {
		const up = this.options.externalUpstream;
		if (!up) return;
		try {
			const rawBody = withBody ? await readBuf(req, MAX_UPLOAD_BYTES) : undefined;
			await proxyExternalSidecarRequest(up, req, res, { nonce: generateCspNonce(), csrfToken, rawBody });
		} catch (err) {
			this.sendErr(res, err, 502);
		}
	}

	private async handleMutate(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
		const oErr = this.verifyOrigin(req, true);
		if (oErr) return this.sendJson(res, 403, { error: oErr });
		const isJson = /^application\/json(?:\s*;|$)/iu.test((hdr(req, "content-type") ?? "").trim());
		if (!isJson && !this.options.externalUpstream) return this.sendJson(res, 415, { error: "JSON required" });
		const sess = this.ticketStore.verifySessionCookie(req.headers.cookie);
		if (!sess) return this.sendJson(res, 401, { error: "Invalid session cookie" });
		if (!this.ticketStore.verifyCsrfToken(sess, hdr(req, "x-drone-csrf")))
			return this.sendJson(res, 403, { error: "Invalid CSRF" });
		if (pathname === "/_sidecar/send-message") {
			if (!isJson) return this.sendJson(res, 415, { error: "JSON required" });
			const body = await this.readJsonOrFail(req, res);
			if (!body) return;
			const valid = pb.validateReviewBridgePayload(body);
			if (!valid) return this.sendJson(res, 400, { error: "Invalid review payload" });
			this.options.onReviewMessage?.(valid);
			return this.sendJson(res, 200, { ok: true, queuedForReview: true, payload: valid });
		}
		if (this.options.externalUpstream) return this.forwardExt(req, res, sess.csrfToken, true);
		const isUp = pathname === "/api/upload-reference-pdf";
		const fn = isUp
			? this.options.onUploadReferencePdf
			: pathname === "/api/mutate"
				? this.options.onMutate
				: undefined;
		if (!fn) return this.sendJson(res, 404, { error: "Not found" });
		const body = await this.readJsonOrFail(req, res, isUp ? MAX_UPLOAD_BYTES : MAX_JSON_BYTES);
		if (!body) return;
		try {
			this.sendJson(res, 200, { ok: true, data: await fn(body) });
		} catch (err) {
			this.sendErr(res, err, 400);
		}
	}

	private async handleGet(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
		const oErr = this.verifyOrigin(req, false);
		if (oErr) return this.sendJson(res, 403, { error: oErr });
		const sess = this.ticketStore.verifySessionCookie(req.headers.cookie);
		if (!sess) return this.sendJson(res, 401, { error: "Invalid session cookie" });
		const nonce = generateCspNonce();
		if (pathname.startsWith(OFFLINE_PDFJS_ROUTE_PREFIX)) {
			try {
				const asset = await tryServeOfflinePdfjsRoute(pathname);
				if (!asset) return this.sendJson(res, 404, { error: "Not found" });
				res.writeHead(200, this.secHeaders(nonce, asset.mimeType));
				res.end(asset.content);
			} catch (err) {
				this.sendErr(res, err, 403);
			}
			return;
		}
		if (pathname === "/api/csrf") {
			const site = hdr(req, "sec-fetch-site")?.trim().toLowerCase() ?? "";
			if (site && site !== "same-origin") return this.sendJson(res, 403, { error: "Same-origin required" });
			return this.sendJson(res, 200, { csrfToken: sess.csrfToken, instanceId: this.instanceId });
		}
		if (this.options.externalUpstream) return this.forwardExt(req, res, sess.csrfToken, false);
		return this.handleBuiltinGet(req, res, pathname, nonce, sess.csrfToken);
	}

	private async handleBuiltinGet(
		req: IncomingMessage,
		res: ServerResponse,
		p: string,
		nonce: string,
		csrf: string,
	): Promise<void> {
		if (p === "/") {
			res.writeHead(200, this.secHeaders(nonce, "text/html; charset=utf-8", { "X-Drone-CSRF": csrf }));
			res.end(
				renderViewerHtml({
					viewId: this.options.viewId,
					instanceId: this.instanceId,
					nonce,
					csrfToken: csrf,
				}),
			);
			return;
		}
		if (p === "/api/state") return this.sendJson(res, 200, this.options.getState());
		if (p === "/api/stream") {
			res.writeHead(200, this.secHeaders(nonce, "application/x-ndjson; charset=utf-8"));
			res.end(`${JSON.stringify({ type: "snapshot", state: this.options.getState() })}\n`);
			return;
		}
		if (p === "/api/events") {
			const h = this.secHeaders(nonce, "text/event-stream; charset=utf-8", { Connection: "keep-alive" });
			res.writeHead(200, h);
			res.write(`data: ${JSON.stringify({ type: "connected", instanceId: this.instanceId })}\n\n`);
			this.sseClients.add(res);
			req.on("close", () => this.sseClients.delete(res));
			return;
		}
		if (p === "/api/export.csv" || p === "/api/export.xlsx") {
			const x = p === "/api/export.xlsx";
			const data = x ? this.options.onExportXlsx?.() : this.options.onExportCsv?.();
			if (data == null) return this.sendJson(res, 404, { error: "Export unavailable" });
			const mt = x
				? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
				: "text/csv; charset=utf-8";
			const disp = `attachment; filename="curated-dataset.${x ? "xlsx" : "csv"}"`;
			res.writeHead(200, this.secHeaders(nonce, mt, { "Content-Disposition": disp }));
			res.end(data);
			return;
		}
		if (p.startsWith("/api/artifacts/")) {
			try {
				const id = decodeURIComponent(p.slice(15));
				const art = await this.options.artifactRegistry.readArtifact(id, this.options.projectCwd);
				const disp = `inline; filename="${art.filename.replaceAll(/["\\\r\n]/gu, "_")}"`;
				res.writeHead(200, this.secHeaders(nonce, art.mimeType, { "Content-Disposition": disp }));
				res.end(art.content);
			} catch (err) {
				const e = err instanceof URIError ? new NshHostError("INVALID_ARGS", "Malformed artifact id") : err;
				this.sendErr(res, e, 404);
			}
			return;
		}
		this.sendJson(res, 404, { error: "Not found" });
	}

	private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const envErr = this.verifyEnvelope(req);
		if (envErr) return this.sendJson(res, 403, { error: envErr });
		const rawUrl = req.url ?? "/";
		if (!rawUrl.startsWith("/") || rawUrl.startsWith("//"))
			return this.sendJson(res, 400, { error: "Invalid URL" });
		const method = (req.method ?? "GET").toUpperCase();
		let pathname: string;
		try {
			pathname = new URL(rawUrl, this.expectedOrigin).pathname;
		} catch {
			return this.sendJson(res, 400, { error: "Malformed URL" });
		}
		if (isBlocked(pathname)) return this.sendJson(res, 403, { error: "Endpoint forbidden" });
		if (method === "GET" && (pathname === "/bootstrap" || pathname === "/preload.js")) {
			const oErr = this.verifyOrigin(req, false);
			if (oErr) return this.sendJson(res, 403, { error: oErr });
			const [nonce, pre] = [generateCspNonce(), pathname === "/preload.js"];
			const mime = pre ? "application/javascript; charset=utf-8" : "text/html; charset=utf-8";
			res.writeHead(200, this.secHeaders(nonce, mime));
			const out = pre
				? pb.renderPreloadScript(this.instanceId, this.theme)
				: renderBootstrapHtml(this.instanceId, nonce);
			res.end(out);
			return;
		}
		if (method === "POST" && pathname === "/api/session") return this.handleSessionExchange(req, res);
		if (MUTATING.has(method)) return this.handleMutate(req, res, pathname);
		if (method === "GET") return this.handleGet(req, res, pathname);
		this.sendJson(res, 405, { error: "Method not allowed" });
	}
}
