import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { sanitizeErrorMessage } from "../hardening";
import { type DroneEvent, NshHostError } from "../types";
import {
	clientIp,
	FORWARDED_EVENT_TYPES,
	LAST_SEEN_THROTTLE_MS,
	readJsonBody,
	SSE_HEARTBEAT_MS,
	sendHtml,
	sendJson,
} from "./http-utils";
import { MobileAssets, type OwningRootResolver } from "./mobile-asset";
import { buildMobileWebManifest, renderMobileWebHtml } from "./mobile-web-app";
import { isMobileDevFixturesEnabled } from "./mobile-web-dev-fixtures";
import {
	buildSessionCookie,
	collectAllowedGatewayHosts,
	findAuthenticatedDevice,
	generateMobileToken,
	hashMobileToken,
	isAllowedMobileRpc,
	type MobileLinkPersisted,
	PairRateLimiter,
	parseMobileToken,
	sanitizeDeviceName,
	timingSafeCodeEqual,
	validateFetchSite,
	validateGatewayHost,
	validatePostHeaders,
} from "./policy";

export interface MobileGatewayStore {
	read(): Promise<MobileLinkPersisted>;
	update(mutate: (old: MobileLinkPersisted) => MobileLinkPersisted): Promise<MobileLinkPersisted>;
}

export interface MobileGatewayOptions {
	readonly store: MobileGatewayStore;
	readonly invokeRpc: (method: string, args: unknown[]) => Promise<unknown>;
	readonly resolveOwningRoot?: OwningRootResolver;
	readonly subscribeEvents?: (listener: (event: DroneEvent) => void) => () => void;
	readonly host?: string;
	readonly portOverride?: number;
	readonly onError?: (message: string) => void;
}

interface SseClient {
	readonly deviceId: string;
	readonly res: ServerResponse;
	readonly heartbeat: NodeJS.Timeout;
}

export class MobileGatewayServer {
	private server: Server | null = null;
	private listeningPort: number | null = null;
	private unsubscribeEvents: (() => void) | null = null;
	private readonly sseClients = new Set<SseClient>();
	private readonly limiter = new PairRateLimiter();
	private readonly lastSeenTouch = new Map<string, number>();
	private readonly html = renderMobileWebHtml({ devFixtures: isMobileDevFixturesEnabled() });
	private readonly manifest = buildMobileWebManifest();
	private syncQueue: Promise<void> = Promise.resolve();

	private readonly assets: MobileAssets;

	constructor(private readonly options: MobileGatewayOptions) {
		this.assets = new MobileAssets(options.invokeRpc, options.resolveOwningRoot);
	}

	getAddress(): { host: string; port: number } | null {
		if (!this.server || this.listeningPort === null) return null;
		return { host: this.options.host ?? "0.0.0.0", port: this.listeningPort };
	}

	sync(state: MobileLinkPersisted): Promise<void> {
		this.syncQueue = this.syncQueue.catch(() => undefined).then(() => this.applySync(state));
		return this.syncQueue;
	}

	disconnectDevice(deviceId: string): void {
		for (const client of [...this.sseClients]) {
			if (client.deviceId === deviceId) this.dropSseClient(client);
		}
	}

	async close(): Promise<void> {
		this.syncQueue = this.syncQueue.catch(() => undefined).then(() => this.stopServer());
		await this.syncQueue;
	}

	private async applySync(state: MobileLinkPersisted): Promise<void> {
		const activeIds = new Set(state.devices.map((d) => d.id));
		for (const client of [...this.sseClients]) {
			if (!activeIds.has(client.deviceId)) this.dropSseClient(client);
		}
		if (!state.enabled) {
			await this.stopServer();
			return;
		}
		if (this.server) return;
		await this.startServer(this.options.portOverride ?? state.port);
	}

	private async startServer(port: number): Promise<void> {
		const host = this.options.host ?? "0.0.0.0";
		const srv = createServer((req, res) => {
			void this.handleRequest(req, res);
		});
		const started = await new Promise<boolean>((resolveStart) => {
			const onError = (error: Error) => {
				const msg = `[mobile-gateway] listen failed on ${host}:${port}: ${sanitizeErrorMessage(error)}`;
				this.options.onError?.(msg);
				resolveStart(false);
			};
			srv.once("error", onError);
			srv.listen(port, host, () => {
				srv.off("error", onError);
				resolveStart(true);
			});
		});
		if (!started) {
			try {
				srv.close();
			} catch {
				// Ignore close errors after failed listen.
			}
			return;
		}
		srv.on("error", (error) => {
			this.options.onError?.(`[mobile-gateway] server error: ${sanitizeErrorMessage(error)}`);
		});
		const addr = srv.address() as AddressInfo | null;
		this.server = srv;
		this.listeningPort = addr?.port ?? port;
		this.unsubscribeEvents = this.options.subscribeEvents?.((event) => this.broadcastEvent(event)) ?? null;
	}

	private async stopServer(): Promise<void> {
		this.unsubscribeEvents?.();
		this.unsubscribeEvents = null;
		for (const client of [...this.sseClients]) {
			this.dropSseClient(client);
		}
		const srv = this.server;
		this.server = null;
		this.listeningPort = null;
		if (!srv) return;
		await new Promise<void>((resolveClose) => {
			srv.close(() => resolveClose());
			srv.closeAllConnections?.();
		});
	}

	private dropSseClient(client: SseClient): void {
		if (!this.sseClients.delete(client)) return;
		clearInterval(client.heartbeat);
		try {
			client.res.end();
		} catch {
			// Ignore broken pipe on shutdown.
		}
	}

	private broadcastEvent(event: DroneEvent): void {
		if (!FORWARDED_EVENT_TYPES.has(event.type) || this.sseClients.size === 0) return;
		const frame = `data: ${JSON.stringify(event)}\n\n`;
		for (const client of [...this.sseClients]) {
			try {
				client.res.write(frame);
			} catch {
				this.dropSseClient(client);
			}
		}
	}

	private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		try {
			const method = (req.method || "GET").toUpperCase();
			const rawPath = (req.url || "/").split("?", 1)[0] ?? "/";
			const isNav =
				method === "GET" && (rawPath === "/" || rawPath === "/pair" || rawPath === "/manifest.json");
			const hostCheck = validateGatewayHost(
				req.headersDistinct.host,
				collectAllowedGatewayHosts(),
				this.listeningPort ?? 0,
			);
			const guard = hostCheck.ok ? validateFetchSite(req.headersDistinct, isNav) : hostCheck;
			if (!guard.ok) {
				sendJson(res, 403, { ok: false, code: "FORBIDDEN", error: guard.reason });
				return;
			}
			const url = new URL(req.url || "/", `http://${req.headers.host}`);
			if (method === "GET" && (url.pathname === "/" || url.pathname === "/pair")) {
				sendHtml(res, this.html);
				return;
			}
			if (method === "GET" && url.pathname === "/manifest.json") {
				res.writeHead(200, {
					"Content-Type": "application/manifest+json; charset=utf-8",
					"Cache-Control": "no-store",
					"X-Content-Type-Options": "nosniff",
				});
				res.end(this.manifest);
				return;
			}
			if (method === "GET" && url.pathname === "/api/health") {
				await this.handleHealth(req, res);
				return;
			}
			if (method === "POST" && url.pathname === "/api/pair") {
				await this.handlePair(req, res);
				return;
			}
			if (method === "POST" && url.pathname === "/api/rpc") {
				await this.handleRpc(req, res);
				return;
			}
			if ((method === "GET" || method === "HEAD") && url.pathname.startsWith("/api/mobile-asset/")) {
				await this.handleAsset(req, res, url);
				return;
			}
			if (method === "GET" && url.pathname === "/api/events") {
				await this.handleEvents(req, res);
				return;
			}
			sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: "Not found" });
		} catch (error) {
			const code = error instanceof NshHostError ? error.code : "INTERNAL_ERROR";
			const status = code === "PAYLOAD_TOO_LARGE" ? 413 : code === "INVALID_JSON" ? 400 : 500;
			sendJson(res, status, { ok: false, code, error: sanitizeErrorMessage(error) });
		}
	}

	private async handleHealth(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const state = await this.options.store.read();
		const device = findAuthenticatedDevice(state.devices, parseMobileToken(req.headers));
		sendJson(res, 200, {
			ok: true,
			enabled: state.enabled,
			accessMode: state.accessMode,
			paired: Boolean(device),
			...(device ? { deviceName: device.name } : {}),
		});
	}

	private async handlePair(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const headerCheck = validatePostHeaders(req.headers);
		if (!headerCheck.ok) {
			sendJson(res, 400, { ok: false, code: "INVALID_REQUEST", error: headerCheck.reason });
			return;
		}
		const ip = clientIp(req);
		if (this.limiter.isBlocked(ip)) {
			sendJson(res, 429, { ok: false, code: "RATE_LIMITED", error: "Too many failed pairing attempts" });
			return;
		}
		const body = (await readJsonBody(req)) as { code?: unknown; deviceName?: unknown };
		const code = typeof body?.code === "string" ? body.code.trim() : "";
		const state = await this.options.store.read();
		const expired = !state.pairingExpiresAt || state.pairingExpiresAt <= Date.now();
		if (!state.enabled || expired || !timingSafeCodeEqual(code, state.pairingCode)) {
			this.limiter.recordFailure(ip);
			sendJson(res, 401, { ok: false, code: "INVALID_PAIRING_CODE", error: "配对码无效或已过期" });
			return;
		}
		this.limiter.reset(ip);
		const token = generateMobileToken();
		const nowIso = new Date().toISOString();
		const device = {
			id: `mob-${randomUUID().slice(0, 8)}`,
			name: sanitizeDeviceName(body?.deviceName),
			pairedAt: nowIso,
			lastSeenAt: nowIso,
			online: true,
			tokenHash: hashMobileToken(token),
		};
		const updated = await this.options.store.update((old) => ({
			...old,
			devices: [...old.devices, device],
		}));
		sendJson(
			res,
			200,
			{
				ok: true,
				accessMode: updated.accessMode,
				device: { id: device.id, name: device.name, pairedAt: device.pairedAt },
			},
			{ "Set-Cookie": buildSessionCookie(token) },
		);
	}

	private async handleRpc(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const headerCheck = validatePostHeaders(req.headers);
		if (!headerCheck.ok) {
			sendJson(res, 400, { ok: false, code: "INVALID_REQUEST", error: headerCheck.reason });
			return;
		}
		const state = await this.options.store.read();
		const device = findAuthenticatedDevice(state.devices, parseMobileToken(req.headers));
		if (!state.enabled || !device) {
			sendJson(res, 401, { ok: false, code: "UNAUTHORIZED", error: "Authentication required" });
			return;
		}
		const body = (await readJsonBody(req)) as { method?: unknown; args?: unknown };
		const rpcMethod = typeof body?.method === "string" ? body.method : "";
		const rpcArgs = Array.isArray(body?.args) ? body.args : [];
		if (!rpcMethod) {
			sendJson(res, 400, { ok: false, code: "INVALID_ARGS", error: "Missing RPC method" });
			return;
		}
		if (!isAllowedMobileRpc(state.accessMode, rpcMethod)) {
			sendJson(res, 403, { ok: false, code: "FORBIDDEN", error: `RPC not permitted: ${rpcMethod}` });
			return;
		}
		this.touchDeviceLastSeen(device.id);
		try {
			const data =
				rpcMethod === "mobile.signAsset"
					? await this.assets.sign(rpcArgs[0], device.tokenHash ?? device.id)
					: await this.options.invokeRpc(rpcMethod, rpcArgs);
			sendJson(res, 200, { ok: true, data });
		} catch (error) {
			const code = error instanceof NshHostError ? error.code : "RPC_ERROR";
			sendJson(res, 400, { ok: false, code, error: sanitizeErrorMessage(error) });
		}
	}

	private async handleAsset(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
		const state = await this.options.store.read();
		const device = findAuthenticatedDevice(state.devices, parseMobileToken(req.headers));
		if (!state.enabled || !device?.tokenHash) {
			res
				.writeHead(401, {
					"Cache-Control": "private, no-store",
					"X-Content-Type-Options": "nosniff",
				})
				.end();
			return;
		}
		this.touchDeviceLastSeen(device.id);
		try {
			await this.assets.serve(req, res, url, device.tokenHash);
		} catch {
			if (!res.headersSent) {
				res
					.writeHead(404, {
						"Cache-Control": "private, no-store",
						"X-Content-Type-Options": "nosniff",
					})
					.end();
			} else {
				res.destroy();
			}
		}
	}

	private async handleEvents(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const state = await this.options.store.read();
		const device = findAuthenticatedDevice(state.devices, parseMobileToken(req.headers));
		if (!state.enabled || !device) {
			sendJson(res, 401, { ok: false, code: "UNAUTHORIZED", error: "Authentication required" });
			return;
		}
		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-transform",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
		});
		res.write(`data: ${JSON.stringify({ type: "access_mode", mode: state.accessMode })}\n\n`);
		const heartbeat = setInterval(() => {
			try {
				res.write(": ping\n\n");
			} catch {
				this.dropSseClient(client);
			}
		}, SSE_HEARTBEAT_MS);
		const client: SseClient = { deviceId: device.id, res, heartbeat };
		this.sseClients.add(client);
		req.on("close", () => this.dropSseClient(client));
	}

	private touchDeviceLastSeen(deviceId: string): void {
		const now = Date.now();
		const prev = this.lastSeenTouch.get(deviceId) ?? 0;
		if (now - prev < LAST_SEEN_THROTTLE_MS) return;
		this.lastSeenTouch.set(deviceId, now);
		const iso = new Date(now).toISOString();
		void this.options.store
			.update((old) => ({
				...old,
				devices: old.devices.map((d) => (d.id === deviceId ? { ...d, lastSeenAt: iso, online: true } : d)),
			}))
			.catch(() => undefined);
	}
}
