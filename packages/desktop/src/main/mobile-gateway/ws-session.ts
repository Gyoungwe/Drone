import type { IncomingMessage } from "node:http";
import { AppContract, channelOf, type MobileAccessMode } from "@drone/shared";
import { type RawData, WebSocket } from "ws";
import type { RegisteredChannelHandler } from "../ipc/bind-contract";
import { createMobileCallerEvent } from "../ipc/caller-guard";
import { resolveAuthorizedMobileFile } from "./file-access";
import { assertMobileMethodAllowed, MobileGatewayPolicyError } from "./policy";
import type { MobileGatewayStore } from "./store";

const AUTH_TIMEOUT_MS = 5_000;
const EVENT_RING_CAPACITY = 512;
const FILE_PREVIEW_CHANNEL = channelOf(AppContract, "filePreview");

interface BufferedEvent {
	seq: number;
	channel: string;
	payload: unknown;
}

interface ActiveMobileClient {
	ws: WebSocket;
	deviceId: string;
	slotId: number;
	alive: boolean;
}

export interface WsHubDeps {
	store: MobileGatewayStore;
	getAllowedRoots: () => Promise<string[]>;
	resolveHandler: (channel: string) => RegisteredChannelHandler | undefined;
	onClientsChanged: () => void;
	now: () => number;
}

export interface MobileWsHub {
	attach(ws: WebSocket, req: IncomingMessage): void;
	broadcast(channel: string, payload: unknown): void;
	broadcastMode(accessMode: MobileAccessMode): void;
	disconnectDevice(deviceId: string): void;
	closeAll(): void;
	heartbeat(): void;
	connectedDeviceIds(): Set<string>;
}

function sendWs(ws: WebSocket, message: unknown): void {
	if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function parseJsonObject(raw: RawData): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(raw.toString("utf8"));
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

async function dispatchMobileInvoke(
	deps: WsHubDeps,
	client: ActiveMobileClient,
	msg: Record<string, unknown>,
): Promise<void> {
	const id = typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : "";
	const channel = typeof msg.channel === "string" ? msg.channel : "";
	const args = Array.isArray(msg.args) ? msg.args : [];
	try {
		assertMobileMethodAllowed(channel, args, deps.store.getState().accessMode);
		if (channel === FILE_PREVIEW_CHANNEL) {
			const target = typeof args[0] === "string" ? args[0] : "";
			const cwd = typeof args[1] === "string" ? args[1] : undefined;
			await resolveAuthorizedMobileFile(target, cwd, deps.getAllowedRoots);
		}
		const handler = deps.resolveHandler(channel);
		if (!handler) throw new Error(`Unknown host channel: ${channel}`);
		const data = await handler(createMobileCallerEvent(client.slotId), ...args);
		sendWs(client.ws, { type: "result", id, ok: true, data });
	} catch (error) {
		if (error instanceof MobileGatewayPolicyError) {
			sendWs(client.ws, {
				type: "result",
				id,
				ok: false,
				error: { code: error.code, message: error.message, uiError: error.uiError },
			});
			return;
		}
		sendWs(client.ws, {
			type: "result",
			id,
			ok: false,
			error: { code: "invoke_failed", message: error instanceof Error ? error.message : String(error) },
		});
	}
}

function authenticateHello(
	deps: WsHubDeps,
	clients: Set<ActiveMobileClient>,
	ring: BufferedEvent[],
	counters: { seq: number; nextSlot: number },
	ws: WebSocket,
	msg: Record<string, unknown>,
): ActiveMobileClient | null {
	if (msg.type !== "hello" || typeof msg.token !== "string") {
		ws.close(4001, "hello_required");
		return null;
	}
	const device = deps.store.authenticateToken(msg.token, deps.now());
	if (!device) {
		ws.close(4001, "invalid_token");
		return null;
	}
	const client: ActiveMobileClient = { ws, deviceId: device.id, slotId: counters.nextSlot++, alive: true };
	clients.add(client);
	sendWs(ws, {
		type: "welcome",
		deviceId: device.id,
		accessMode: deps.store.getState().accessMode,
		currentSeq: counters.seq,
	});
	const lastSeq =
		typeof msg.lastSeq === "number" && Number.isFinite(msg.lastSeq) ? msg.lastSeq : counters.seq;
	for (const ev of ring) {
		if (ev.seq > lastSeq) sendWs(ws, { type: "event", ...ev });
	}
	void deps.store.touchDevice(device.id, deps.now());
	deps.onClientsChanged();
	return client;
}

/** 管理移动端 WebSocket 连接生命周期、首帧 hello 鉴权、512 环形事件补发与 invoke 硬策略分发。 */
export function createMobileWsHub(deps: WsHubDeps): MobileWsHub {
	const clients = new Set<ActiveMobileClient>();
	const ring: BufferedEvent[] = [];
	const counters = { seq: 0, nextSlot: 1 };

	return {
		attach(ws, req) {
			if (new URL(req.url ?? "/mobile/ws", "http://127.0.0.1").searchParams.has("token")) {
				ws.close(4002, "token_in_query_forbidden");
				return;
			}
			const holder: { client: ActiveMobileClient | null } = { client: null };
			const authTimer = setTimeout(() => {
				if (!holder.client) ws.close(4001, "auth_timeout");
			}, AUTH_TIMEOUT_MS);
			ws.on("pong", () => {
				if (holder.client) holder.client.alive = true;
			});
			ws.on("close", () => {
				clearTimeout(authTimer);
				if (holder.client) {
					clients.delete(holder.client);
					deps.onClientsChanged();
				}
			});
			ws.on("message", (raw) => {
				const msg = parseJsonObject(raw);
				if (!msg) return;
				if (!holder.client) {
					clearTimeout(authTimer);
					holder.client = authenticateHello(deps, clients, ring, counters, ws, msg);
					return;
				}
				if (msg.type === "invoke") void dispatchMobileInvoke(deps, holder.client, msg);
			});
		},
		broadcast(channel, payload) {
			const entry: BufferedEvent = { seq: ++counters.seq, channel, payload };
			ring.push(entry);
			if (ring.length > EVENT_RING_CAPACITY) ring.shift();
			for (const client of clients) sendWs(client.ws, { type: "event", ...entry });
		},
		broadcastMode(accessMode) {
			for (const client of clients) sendWs(client.ws, { type: "mode", accessMode });
		},
		disconnectDevice(deviceId) {
			for (const client of [...clients]) {
				if (client.deviceId === deviceId) {
					clients.delete(client);
					client.ws.close(4001, "device_revoked");
				}
			}
		},
		closeAll() {
			for (const client of clients) client.ws.close(1001, "gateway_stopped");
			clients.clear();
		},
		heartbeat() {
			for (const client of clients) {
				if (!client.alive) client.ws.terminate();
				else {
					client.alive = false;
					client.ws.ping();
				}
			}
		},
		connectedDeviceIds: () => new Set([...clients].map((c) => c.deviceId)),
	};
}
