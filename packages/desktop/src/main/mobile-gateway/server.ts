import { createServer, type IncomingMessage, type Server } from "node:http";
import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import type { MobileLinkPrefsPatch, MobileLinkState } from "@drone/shared";
import { WebSocketServer } from "ws";
import { getRegisteredChannelHandler, type RegisteredChannelHandler } from "../ipc/bind-contract";
import { createMobileHttpHandler, isSameOriginHeader } from "./http-routes";
import { discoverMobileUrls, isRemoteIpAllowed, pickPreferredOrigin, resolveBindHost } from "./network";
import {
	createMobileGatewayStore,
	DEFAULT_GATEWAY_PORT,
	generateGatewayOtp,
	type MobileGatewayStore,
	verifyOtpConstantTime,
} from "./store";
import { createMobileWsHub, type MobileWsHub } from "./ws-session";

const OTP_TTL_MS = 300_000;
const HEARTBEAT_MS = 15_000;

export interface MobileGatewayOptions {
	storePath: string;
	preferredPort?: number;
	staticDir?: string;
	devRendererUrl?: string;
	getAllowedRoots: () => Promise<string[]>;
	resolveHandler?: (channel: string) => RegisteredChannelHandler | undefined;
	onStateChanged?: (state: MobileLinkState) => void;
	now?: () => number;
}

export interface MobileGateway {
	start(): Promise<MobileLinkState>;
	dispose(): Promise<void>;
	getState(): MobileLinkState;
	setPrefs(patch: MobileLinkPrefsPatch): Promise<MobileLinkState>;
	refreshOtp(): MobileLinkState;
	revokeDevice(deviceId: string): Promise<MobileLinkState>;
	broadcast(channel: string, payload: unknown): void;
}

interface GatewayRuntime {
	server: Server | null;
	wss: WebSocketServer | null;
	heartbeat: ReturnType<typeof setInterval> | null;
	listening: boolean;
	boundPort: number;
	otp: string;
	otpExpiresAt: number;
}

function proxyUpgradeToDevServer(req: IncomingMessage, socket: Duplex, head: Buffer, devUrl: string): void {
	const target = new URL(devUrl);
	const upstream = createConnection({
		host: target.hostname,
		port: Number(target.port || (target.protocol === "https:" ? 443 : 80)),
	});
	upstream.on("connect", () => {
		const rawHeaders = Object.entries(req.headers)
			.map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : (v ?? "")}`)
			.join("\r\n");
		upstream.write(`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/1.1\r\n${rawHeaders}\r\n\r\n`);
		if (head.length > 0) upstream.write(head);
		upstream.pipe(socket);
		socket.pipe(upstream);
	});
	upstream.on("error", () => socket.destroy());
	socket.on("error", () => upstream.destroy());
}

async function listenWithPortFallback(server: Server, basePort: number, host: string): Promise<number> {
	let port = basePort;
	for (let attempt = 0; attempt < 20; attempt += 1) {
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(port, host, () => {
					server.off("error", reject);
					resolve();
				});
			});
			const addr = server.address();
			return typeof addr === "object" && addr ? addr.port : port;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EADDRINUSE" && port > 0) {
				port += 1;
				continue;
			}
			throw error;
		}
	}
	throw new Error(`Unable to bind Mobile Gateway starting at port ${basePort}`);
}

function buildGatewayState(
	store: MobileGatewayStore,
	runtime: GatewayRuntime,
	wsHub: MobileWsHub,
): MobileLinkState {
	const persisted = store.getState();
	const port = runtime.listening ? runtime.boundPort : persisted.port;
	const urls = discoverMobileUrls(port);
	const origin = pickPreferredOrigin(urls, persisted.channels);
	return {
		enabled: persisted.enabled,
		listening: runtime.listening,
		port,
		urls,
		accessMode: persisted.accessMode,
		channels: { ...persisted.channels },
		pairing: {
			otp: runtime.otp,
			expiresAt: runtime.otpExpiresAt,
			pairUrl: `${origin}/?pair=${encodeURIComponent(runtime.otp)}`,
		},
		devices: store.listPublicDevices(wsHub.connectedDeviceIds()),
	};
}

async function stopGatewayListener(runtime: GatewayRuntime, wsHub: MobileWsHub): Promise<void> {
	if (runtime.heartbeat) {
		clearInterval(runtime.heartbeat);
		runtime.heartbeat = null;
	}
	wsHub.closeAll();
	runtime.wss?.close();
	runtime.wss = null;
	if (runtime.server) {
		await new Promise<void>((resolve) => runtime.server?.close(() => resolve()));
		runtime.server = null;
	}
	runtime.listening = false;
}

async function startGatewayListener(
	options: MobileGatewayOptions,
	store: MobileGatewayStore,
	runtime: GatewayRuntime,
	wsHub: MobileWsHub,
	nowFn: () => number,
	onChanged: () => void,
): Promise<void> {
	const persisted = store.getState();
	if (!persisted.enabled) return;
	const host = resolveBindHost(persisted.channels);
	const httpHandler = createMobileHttpHandler({
		pairWithOtp: async ({ otp, deviceName, platform, now }) => {
			if (now > runtime.otpExpiresAt || !verifyOtpConstantTime(otp, runtime.otp)) {
				return { ok: false, error: "invalid_or_expired_otp" };
			}
			runtime.otp = generateGatewayOtp();
			runtime.otpExpiresAt = nowFn() + OTP_TTL_MS;
			const { device, token } = await store.registerDevice({ name: deviceName, platform, now });
			onChanged();
			return { ok: true, deviceId: device.id, deviceToken: token, accessMode: store.getState().accessMode };
		},
		authenticateToken: (token) => {
			const device = store.authenticateToken(token, nowFn());
			if (!device) return null;
			return {
				deviceId: device.id,
				deviceName: device.name,
				accessMode: store.getState().accessMode,
			};
		},
		getAllowedRoots: options.getAllowedRoots,
		getChannels: () => store.getState().channels,
		staticDir: options.staticDir,
		devRendererUrl: options.devRendererUrl,
		now: nowFn,
	});
	const server = createServer((req, res) => void httpHandler(req, res));
	const wss = new WebSocketServer({ noServer: true });
	wss.on("connection", (ws, req) => wsHub.attach(ws, req));
	server.on("upgrade", (req, socket, head) => {
		if (!isRemoteIpAllowed(req.socket.remoteAddress, store.getState().channels)) {
			socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		const rawUrl = req.url ?? "/";
		if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
			socket.destroy();
			return;
		}
		const url = new URL(rawUrl, "http://127.0.0.1");
		if (url.pathname === "/mobile/ws") {
			const origin = req.headers.origin;
			const allowedOrigin =
				typeof origin !== "string" ||
				isSameOriginHeader(origin, req.headers.host) ||
				origin === "capacitor://localhost" ||
				origin === "ionic://localhost" ||
				origin === "https://localhost";
			if (!allowedOrigin) {
				socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
			wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
		} else if (options.devRendererUrl) {
			proxyUpgradeToDevServer(req, socket, head, options.devRendererUrl);
		} else {
			socket.destroy();
		}
	});
	const actualPort = await listenWithPortFallback(server, options.preferredPort ?? persisted.port, host);
	runtime.server = server;
	runtime.wss = wss;
	runtime.listening = true;
	runtime.boundPort = actualPort;
	if (actualPort > 0 && options.preferredPort === undefined) await store.setPort(actualPort);
	runtime.heartbeat = setInterval(() => wsHub.heartbeat(), HEARTBEAT_MS);
	runtime.heartbeat.unref();
}

/** 创建主进程 Mobile Gateway（HTTP + WS + OTP 配对 + 端口顺延持久化）。 */
export function createMobileGateway(options: MobileGatewayOptions): MobileGateway {
	const store = createMobileGatewayStore(options.storePath);
	const nowFn = options.now ?? (() => Date.now());
	const runtime: GatewayRuntime = {
		server: null,
		wss: null,
		heartbeat: null,
		listening: false,
		boundPort: options.preferredPort ?? DEFAULT_GATEWAY_PORT,
		otp: generateGatewayOtp(),
		otpExpiresAt: nowFn() + OTP_TTL_MS,
	};
	const wsHub = createMobileWsHub({
		store,
		getAllowedRoots: options.getAllowedRoots,
		resolveHandler: options.resolveHandler ?? getRegisteredChannelHandler,
		onClientsChanged: () => void emitChanged(),
		now: nowFn,
	});
	const emitChanged = (): MobileLinkState => {
		const snapshot = buildGatewayState(store, runtime, wsHub);
		options.onStateChanged?.(snapshot);
		return snapshot;
	};

	return {
		async start() {
			await store.load();
			if (store.getState().enabled)
				await startGatewayListener(options, store, runtime, wsHub, nowFn, emitChanged);
			return emitChanged();
		},
		dispose: () => stopGatewayListener(runtime, wsHub),
		getState: () => buildGatewayState(store, runtime, wsHub),
		async setPrefs(patch) {
			const prev = store.getState();
			const prevHost = resolveBindHost(prev.channels);
			const next = await store.updatePrefs(patch);
			if (!next.enabled) {
				await stopGatewayListener(runtime, wsHub);
			} else if (!runtime.listening || prevHost !== resolveBindHost(next.channels)) {
				await stopGatewayListener(runtime, wsHub);
				await startGatewayListener(options, store, runtime, wsHub, nowFn, emitChanged);
			}
			if (prev.accessMode !== next.accessMode) wsHub.broadcastMode(next.accessMode);
			wsHub.enforceChannels(next.channels);
			return emitChanged();
		},
		refreshOtp() {
			runtime.otp = generateGatewayOtp();
			runtime.otpExpiresAt = nowFn() + OTP_TTL_MS;
			return emitChanged();
		},
		async revokeDevice(deviceId) {
			await store.revokeDevice(deviceId);
			wsHub.disconnectDevice(deviceId);
			return emitChanged();
		},
		broadcast: (channel, payload) => wsHub.broadcast(channel, payload),
	};
}
