import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { PluginViewerKind } from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError } from "../nsh-host/types";
import type { ArtifactAccessRegistry } from "./artifact-access";
import { type ApprovedCdnOrigin, buildSecurityHeaders, generateCspNonce } from "./asset-policy";
import {
	buildSidecarThemeTokens,
	renderPreloadScript,
	type SidecarThemeTokens,
	type StructuredReviewPayload,
	validateReviewBridgePayload,
} from "./preload-bridge";
import { type BootstrapTicketPayload, SessionTicketStore, timingSafeEqualUtf8 } from "./session-ticket";
import { renderBootstrapHtml, renderViewerHtml } from "./viewers/viewer-html";
import type { ViewerStateEvent } from "./viewers/viewer-state";

const MAX_JSON_BODY_BYTES = 16 * 1024;
const BLOCKED_PATH_PREFIXES = ["/mcp", "/workspace-file", "/rpc"] as const;
const MUTATING_METHODS = new Set(["POST", "PUT", "DELETE", "PATCH"]);

export interface SidecarProxyOptions {
	readonly instanceId: string;
	readonly viewId: PluginViewerKind;
	readonly projectCwd?: string;
	readonly theme?: SidecarThemeTokens;
	readonly externalCdns?: readonly ApprovedCdnOrigin[];
	readonly artifactRegistry: ArtifactAccessRegistry;
	readonly getState: () => unknown;
	readonly onMutate?: (payload: Readonly<Record<string, unknown>>) => Promise<unknown> | unknown;
	readonly onExportCsv?: () => string | null;
	readonly onReviewMessage?: (payload: StructuredReviewPayload) => void;
	readonly subscribeEvents?: (listener: (ev: ViewerStateEvent) => void) => () => void;
	readonly now?: () => number;
}

const isLoopbackAddress = (addr: string | undefined): boolean =>
	addr === "127.0.0.1" || addr === "::ffff:127.0.0.1" || addr === "::1";

function inspectRawHeaders(rawHeaders: readonly string[]): {
	hostCount: number;
	originCount: number;
	hasForwarded: boolean;
} {
	let hostCount = 0;
	let originCount = 0;
	let hasForwarded = false;
	for (let i = 0; i < rawHeaders.length; i += 2) {
		const name = (rawHeaders[i] ?? "").toLowerCase();
		if (name === "host") hostCount += 1;
		if (name === "origin") originCount += 1;
		if (name === "forwarded" || name.startsWith("x-forwarded-")) hasForwarded = true;
	}
	return { hostCount, originCount, hasForwarded };
}

const isBlockedPath = (pathname: string): boolean => {
	const lower = pathname.toLowerCase();
	return BLOCKED_PATH_PREFIXES.some((p) => lower === p || lower.startsWith(`${p}/`));
};

async function readBoundedJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > MAX_JSON_BODY_BYTES) throw new NshHostError("PAYLOAD_TOO_LARGE", "Body too large");
		chunks.push(buf);
	}
	const text = Buffer.concat(chunks).toString("utf8").trim();
	if (!text) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new NshHostError("INVALID_ARGS", "Malformed JSON body");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new NshHostError("INVALID_ARGS", "JSON body must be an object");
	}
	return parsed as Record<string, unknown>;
}

export class SidecarSecurityProxy {
	readonly instanceId: string;
	readonly ticketStore: SessionTicketStore;
	private readonly options: SidecarProxyOptions;
	private readonly sseClients = new Set<ServerResponse>();
	private theme: SidecarThemeTokens;
	private server: Server | null = null;
	private boundPort = 0;
	private unsubscribeEvents: (() => void) | null = null;

	constructor(options: SidecarProxyOptions) {
		this.options = options;
		this.instanceId = options.instanceId;
		this.theme = options.theme ?? buildSidecarThemeTokens("warm-alabaster");
		this.ticketStore = new SessionTicketStore({
			instanceId: options.instanceId,
			...(options.now ? { now: options.now } : {}),
		});
	}

	get port(): number {
		return this.boundPort;
	}
	get expectedHost(): string {
		return `127.0.0.1:${this.boundPort}`;
	}
	get expectedOrigin(): string {
		return `http://127.0.0.1:${this.boundPort}`;
	}
	get bootstrapUrl(): string {
		return `${this.expectedOrigin}/bootstrap`;
	}
	get isListening(): boolean {
		return this.server !== null && this.boundPort > 0;
	}
	issueBootstrapTicket(ttlMs?: number): BootstrapTicketPayload {
		return this.ticketStore.issueBootstrapTicket(ttlMs);
	}
	updateTheme(theme: SidecarThemeTokens): void {
		this.theme = theme;
	}

	async start(): Promise<{ readonly port: number; readonly origin: string; readonly bootstrapUrl: string }> {
		if (this.server) {
			return { port: this.boundPort, origin: this.expectedOrigin, bootstrapUrl: this.bootstrapUrl };
		}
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
		this.server = server;
		this.boundPort = addr.port;
		this.unsubscribeEvents = this.options.subscribeEvents?.((ev) => this.broadcastSse(ev)) ?? null;
		return { port: this.boundPort, origin: this.expectedOrigin, bootstrapUrl: this.bootstrapUrl };
	}

	async stop(): Promise<void> {
		this.ticketStore.revokeAll();
		this.unsubscribeEvents?.();
		this.unsubscribeEvents = null;
		for (const client of this.sseClients) client.end();
		this.sseClients.clear();
		const active = this.server;
		this.server = null;
		this.boundPort = 0;
		if (!active) return;
		active.closeAllConnections?.();
		await new Promise<void>((res) => active.close(() => res()));
	}

	private broadcastSse(event: ViewerStateEvent): void {
		const payload = `data: ${JSON.stringify(event)}\n\n`;
		for (const c of this.sseClients) if (!c.writableEnded) c.write(payload);
	}

	private secHeaders(nonce: string, contentType: string, extra?: Record<string, string>) {
		return {
			...buildSecurityHeaders({ nonce, externalCdns: this.options.externalCdns }),
			"Content-Type": contentType,
			...extra,
		};
	}

	private sendJson(res: ServerResponse, status: number, body: unknown, extra?: Record<string, string>): void {
		res.writeHead(status, this.secHeaders(generateCspNonce(), "application/json; charset=utf-8", extra));
		res.end(JSON.stringify(body));
	}

	private verifyEnvelope(req: IncomingMessage): string | null {
		if (!isLoopbackAddress(req.socket.remoteAddress)) return "Non-loopback peer rejected";
		const { hostCount, originCount, hasForwarded } = inspectRawHeaders(req.rawHeaders);
		if (hostCount !== 1 || originCount > 1 || hasForwarded || req.headers.host !== this.expectedHost) {
			return "Invalid Host, duplicate Origin, or forbidden Forwarded header";
		}
		const instHdr = req.headers["x-drone-instance"];
		if (instHdr !== undefined) {
			if (typeof instHdr !== "string" || !timingSafeEqualUtf8(instHdr, this.instanceId)) {
				return "Instance header mismatch";
			}
		}
		return null;
	}

	private verifyOrigin(req: IncomingMessage, required: boolean): string | null {
		const fetchSite = req.headers["sec-fetch-site"];
		if (fetchSite !== undefined) {
			const site = typeof fetchSite === "string" ? fetchSite.trim().toLowerCase() : "";
			if (required ? site !== "same-origin" : site === "cross-site") {
				return "Cross-site Sec-Fetch-Site rejected";
			}
		}
		const origin = req.headers.origin;
		if (origin === undefined) return required ? "Missing Origin header" : null;
		return origin === this.expectedOrigin ? null : "Origin mismatch";
	}

	private async readBodyOrSendError(
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<Record<string, unknown> | null> {
		try {
			return await readBoundedJsonBody(req);
		} catch (err) {
			const status = err instanceof NshHostError && err.code === "PAYLOAD_TOO_LARGE" ? 413 : 400;
			this.sendJson(res, status, { error: err instanceof Error ? err.message : "Invalid body" });
			return null;
		}
	}

	private async handleSessionExchange(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const originErr = this.verifyOrigin(req, true);
		if (originErr) return this.sendJson(res, 403, { error: originErr });
		const body = await this.readBodyOrSendError(req, res);
		if (!body) return;
		const ticket = typeof body.ticket === "string" ? body.ticket : undefined;
		const csrfToken = typeof body.csrfToken === "string" ? body.csrfToken : undefined;
		const hdrCsrf = typeof req.headers["x-drone-csrf"] === "string" ? req.headers["x-drone-csrf"] : undefined;
		if (hdrCsrf !== undefined && csrfToken !== undefined && !timingSafeEqualUtf8(hdrCsrf, csrfToken)) {
			return this.sendJson(res, 403, { error: "CSRF header mismatch" });
		}
		const redeemed = this.ticketStore.redeemBootstrapTicket(ticket, csrfToken ?? hdrCsrf);
		if (!redeemed) return this.sendJson(res, 401, { error: "Invalid or expired bootstrap ticket" });
		this.sendJson(
			res,
			200,
			{ ok: true, instanceId: this.instanceId },
			{ "Set-Cookie": redeemed.setCookieHeader },
		);
	}

	private async handleMutate(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
		const originErr = this.verifyOrigin(req, true);
		if (originErr) return this.sendJson(res, 403, { error: originErr });
		const contentType = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "";
		if (!/^application\/json(?:\s*;|$)/iu.test(contentType.trim())) {
			return this.sendJson(res, 415, { error: "Content-Type must be application/json" });
		}
		const session = this.ticketStore.verifySessionCookie(req.headers.cookie);
		if (!session) return this.sendJson(res, 401, { error: "Missing or invalid instance session cookie" });
		const csrf = typeof req.headers["x-drone-csrf"] === "string" ? req.headers["x-drone-csrf"] : undefined;
		if (!this.ticketStore.verifyCsrfToken(session, csrf))
			return this.sendJson(res, 403, { error: "Invalid CSRF" });
		const body = await this.readBodyOrSendError(req, res);
		if (!body) return;
		if (pathname === "/_sidecar/send-message") {
			const validated = validateReviewBridgePayload(body);
			if (!validated) return this.sendJson(res, 400, { error: "Invalid review payload" });
			this.options.onReviewMessage?.(validated);
			return this.sendJson(res, 200, { ok: true, queuedForReview: true, payload: validated });
		}
		if (pathname === "/api/mutate" && this.options.onMutate) {
			try {
				return this.sendJson(res, 200, { ok: true, data: await this.options.onMutate(body) });
			} catch (err) {
				const code = err && typeof err === "object" && "code" in err ? String(err.code) : "MUTATE_FAILED";
				return this.sendJson(res, code === "REVISION_CONFLICT" ? 409 : 400, {
					ok: false,
					errorCode: code,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		this.sendJson(res, 404, { error: "Not found" });
	}

	private async handleGet(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
		const originErr = this.verifyOrigin(req, false);
		if (originErr) return this.sendJson(res, 403, { error: originErr });
		const session = this.ticketStore.verifySessionCookie(req.headers.cookie);
		if (!session) {
			return this.sendJson(res, 401, { error: "Missing or invalid instance session cookie" });
		}
		const nonce = generateCspNonce();
		if (pathname === "/") {
			res.writeHead(
				200,
				this.secHeaders(nonce, "text/html; charset=utf-8", { "X-Drone-CSRF": session.csrfToken }),
			);
			res.end(
				renderViewerHtml({
					viewId: this.options.viewId,
					instanceId: this.instanceId,
					nonce,
					csrfToken: session.csrfToken,
				}),
			);
			return;
		}
		if (pathname === "/api/csrf") {
			const site =
				typeof req.headers["sec-fetch-site"] === "string"
					? req.headers["sec-fetch-site"].trim().toLowerCase()
					: "";
			if (site && site !== "same-origin")
				return this.sendJson(res, 403, { error: "Same-origin Sec-Fetch-Site required" });
			return this.sendJson(res, 200, { csrfToken: session.csrfToken, instanceId: this.instanceId });
		}
		if (pathname === "/api/state") return this.sendJson(res, 200, this.options.getState());
		if (pathname === "/api/stream") {
			res.writeHead(200, this.secHeaders(nonce, "application/x-ndjson; charset=utf-8"));
			res.end(`${JSON.stringify({ type: "snapshot", state: this.options.getState() })}\n`);
			return;
		}
		if (pathname === "/api/events") {
			res.writeHead(
				200,
				this.secHeaders(nonce, "text/event-stream; charset=utf-8", { Connection: "keep-alive" }),
			);
			res.write(`data: ${JSON.stringify({ type: "connected", instanceId: this.instanceId })}\n\n`);
			this.sseClients.add(res);
			req.on("close", () => this.sseClients.delete(res));
			return;
		}
		if (pathname === "/api/export.csv") {
			const csv = this.options.onExportCsv?.();
			if (csv == null) return this.sendJson(res, 404, { error: "CSV unavailable" });
			const hdrs = { "Content-Disposition": 'attachment; filename="curated-dataset.csv"' };
			res.writeHead(200, this.secHeaders(nonce, "text/csv; charset=utf-8", hdrs));
			res.end(csv);
			return;
		}
		if (pathname.startsWith("/api/artifacts/")) {
			let artifactId: string;
			try {
				artifactId = decodeURIComponent(pathname.slice("/api/artifacts/".length));
			} catch {
				return this.sendJson(res, 400, { error: "Malformed artifact identifier" });
			}
			return this.serveArtifact(res, nonce, artifactId);
		}
		this.sendJson(res, 404, { error: "Not found" });
	}

	private async serveArtifact(res: ServerResponse, nonce: string, artifactId: string): Promise<void> {
		try {
			const art = await this.options.artifactRegistry.readArtifact(artifactId, this.options.projectCwd);
			const disp = `inline; filename="${art.filename.replaceAll(/["\\\r\n]/gu, "_")}"`;
			res.writeHead(200, this.secHeaders(nonce, art.mimeType, { "Content-Disposition": disp }));
			res.end(art.content);
		} catch (err) {
			const code = err instanceof NshHostError ? err.code : "NOT_FOUND";
			const status = code === "FORBIDDEN" ? 403 : code === "PAYLOAD_TOO_LARGE" ? 413 : 404;
			this.sendJson(res, status, { error: err instanceof Error ? err.message : "Artifact error" });
		}
	}

	private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const envelopeErr = this.verifyEnvelope(req);
		if (envelopeErr) return this.sendJson(res, 403, { error: envelopeErr });
		const rawUrl = req.url ?? "/";
		if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
			return this.sendJson(res, 400, { error: "Invalid request target" });
		}
		const method = (req.method ?? "GET").toUpperCase();
		let pathname: string;
		try {
			pathname = new URL(rawUrl, this.expectedOrigin).pathname;
		} catch {
			return this.sendJson(res, 400, { error: "Malformed request URL" });
		}
		if (isBlockedPath(pathname)) return this.sendJson(res, 403, { error: "Endpoint forbidden" });
		if (method === "GET" && (pathname === "/bootstrap" || pathname === "/preload.js")) {
			const originErr = this.verifyOrigin(req, false);
			if (originErr) return this.sendJson(res, 403, { error: originErr });
			const nonce = generateCspNonce();
			const isPreload = pathname === "/preload.js";
			const mime = isPreload ? "application/javascript; charset=utf-8" : "text/html; charset=utf-8";
			res.writeHead(200, this.secHeaders(nonce, mime));
			res.end(
				isPreload
					? renderPreloadScript(this.instanceId, this.theme)
					: renderBootstrapHtml(this.instanceId, nonce),
			);
			return;
		}
		if (method === "POST" && pathname === "/api/session") return this.handleSessionExchange(req, res);
		if (MUTATING_METHODS.has(method)) return this.handleMutate(req, res, pathname);
		if (method === "GET") return this.handleGet(req, res, pathname);
		this.sendJson(res, 405, { error: "Method not allowed" });
	}
}
