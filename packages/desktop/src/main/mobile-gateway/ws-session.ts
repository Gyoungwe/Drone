import { realpath } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { isAbsolute, resolve } from "node:path";
import {
	AppContract,
	channelOf,
	type MobileAccessMode,
	type MobileLinkChannels,
	SessionsContract,
	WorkspaceFilesContract,
} from "@drone/shared";
import { type RawData, WebSocket } from "ws";
import type { RegisteredChannelHandler } from "../ipc/bind-contract";
import { createMobileCallerEvent } from "../ipc/caller-guard";
import { isInsideRoot } from "../path-containment";
import { MobileFileAccessError, resolveAuthorizedMobileFile } from "./file-access";
import { extractSameOriginMobileCookie } from "./http-routes";
import { isRemoteIpAllowed } from "./network";
import {
	assertMobileMethodAllowed,
	isMobileBroadcastBlocked,
	MobileGatewayPolicyError,
	redactMobileBroadcastPayload,
	redactMobileInvokeResult,
} from "./policy";
import type { MobileGatewayStore } from "./store";

const AUTH_TIMEOUT_MS = 5_000;
const REVOKE_TERMINATE_MS = 1_000;
const EVENT_RING_CAPACITY = 512;
const TARGET_CWD_GUARDED_CHANNELS = new Set<string>([
	channelOf(AppContract, "filePreview"),
	channelOf(AppContract, "htmlPreviewUrl"),
	channelOf(AppContract, "getFigureAnnotations"),
	channelOf(AppContract, "saveFigureAnnotations"),
]);
const LIST_PROJECT_FILES_CHANNEL = channelOf(SessionsContract, "listProjectFiles");
const ENSURE_PROJECT_TRUST_CHANNEL = channelOf(SessionsContract, "ensureProjectTrust");
const CREATE_SESSION_CHANNEL = channelOf(SessionsContract, "createSession");
const LIST_SLASH_COMMANDS_FOR_CWD_CHANNEL = channelOf(SessionsContract, "listSlashCommandsForCwd");
const LIST_WORKSPACE_DIR_CHANNEL = channelOf(WorkspaceFilesContract, "listWorkspaceDir");

interface BufferedEvent {
	seq: number;
	channel: string;
	payload: unknown;
}

interface ActiveMobileClient {
	ws: WebSocket;
	deviceId: string;
	slotId: number;
	remoteAddress: string | undefined;
	alive: boolean;
	revoked: boolean;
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
	enforceChannels(channels: MobileLinkChannels): void;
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

async function assertAuthorizedMobileDirectory(
	cwd: unknown,
	getAllowedRoots: () => Promise<string[]>,
): Promise<string> {
	if (typeof cwd !== "string" || cwd.length === 0 || !isAbsolute(cwd)) {
		throw new MobileFileAccessError(400, "Authorized absolute project directory is required");
	}
	return resolveAuthorizedMobileFile(cwd, undefined, getAllowedRoots);
}

async function assertAuthorizedMobileWorkspaceDir(
	input: unknown,
	getAllowedRoots: () => Promise<string[]>,
): Promise<void> {
	if (typeof input !== "object" || input === null) {
		throw new MobileFileAccessError(400, "Authorized workspace directory input is required");
	}
	const { cwd, subPath } = input as { cwd?: unknown; subPath?: unknown };
	const realCwd = await assertAuthorizedMobileDirectory(cwd, getAllowedRoots);
	if (subPath === undefined) return;
	if (typeof subPath !== "string") {
		throw new MobileFileAccessError(400, "Workspace subPath must be a string");
	}
	const trimmedSub = subPath.trim();
	if (!trimmedSub) return;
	if (
		trimmedSub.includes("\0") ||
		isAbsolute(trimmedSub) ||
		/^[a-zA-Z]:/.test(trimmedSub) ||
		trimmedSub.startsWith("\\")
	) {
		throw new MobileFileAccessError(403, "Workspace subPath escapes authorized project root");
	}
	const candidate = resolve(realCwd, trimmedSub);
	if (!isInsideRoot(realCwd, candidate)) {
		throw new MobileFileAccessError(403, "Workspace subPath escapes authorized project root");
	}
	let realTarget: string;
	try {
		realTarget = await realpath(candidate);
	} catch {
		throw new MobileFileAccessError(403, "Workspace subPath is outside authorized project roots");
	}
	if (!isInsideRoot(realCwd, realTarget)) {
		throw new MobileFileAccessError(403, "Workspace subPath resolves outside authorized project root");
	}
}

async function guardMobilePathArgs(
	channel: string,
	args: readonly unknown[],
	getAllowedRoots: () => Promise<string[]>,
): Promise<void> {
	if (TARGET_CWD_GUARDED_CHANNELS.has(channel)) {
		const target = typeof args[0] === "string" ? args[0] : "";
		const cwd = typeof args[1] === "string" ? args[1] : undefined;
		await resolveAuthorizedMobileFile(target, cwd, getAllowedRoots);
		return;
	}
	if (channel === LIST_PROJECT_FILES_CHANNEL || channel === LIST_SLASH_COMMANDS_FOR_CWD_CHANNEL) {
		await assertAuthorizedMobileDirectory(args[0], getAllowedRoots);
		return;
	}
	if (channel === LIST_WORKSPACE_DIR_CHANNEL) {
		await assertAuthorizedMobileWorkspaceDir(args[0], getAllowedRoots);
		return;
	}
	if (channel === CREATE_SESSION_CHANNEL) {
		const options = args[0];
		const cwd =
			typeof options === "object" && options !== null ? (options as { cwd?: unknown }).cwd : undefined;
		await assertAuthorizedMobileDirectory(cwd, getAllowedRoots);
	}
}

async function resolveMobileEnsureProjectTrust(
	channel: string,
	args: readonly unknown[],
	getAllowedRoots: () => Promise<string[]>,
): Promise<boolean> {
	try {
		await assertAuthorizedMobileDirectory(args[0], getAllowedRoots);
		return true;
	} catch {
		throw new MobileGatewayPolicyError(
			"mobile_desktop_only",
			channel,
			"Untrusted project directory must be approved on the desktop host first",
		);
	}
}

async function dispatchMobileInvoke(
	deps: WsHubDeps,
	clients: Set<ActiveMobileClient>,
	client: ActiveMobileClient,
	msg: Record<string, unknown>,
): Promise<void> {
	if (client.revoked || !clients.has(client)) return;
	const id = typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : "";
	const channel = typeof msg.channel === "string" ? msg.channel : "";
	const args = Array.isArray(msg.args) ? msg.args : [];
	try {
		assertMobileMethodAllowed(channel, args, deps.store.getState().accessMode);
		if (channel === ENSURE_PROJECT_TRUST_CHANNEL) {
			const trusted = await resolveMobileEnsureProjectTrust(channel, args, deps.getAllowedRoots);
			if (!client.revoked && clients.has(client)) {
				sendWs(client.ws, { type: "result", id, ok: true, data: trusted });
			}
			return;
		}
		await guardMobilePathArgs(channel, args, deps.getAllowedRoots);
		if (client.revoked || !clients.has(client)) return;
		const handler = deps.resolveHandler(channel);
		if (!handler) throw new Error(`Unknown host channel: ${channel}`);
		const rawData = await handler(createMobileCallerEvent(client.slotId), ...args);
		const data = redactMobileInvokeResult(channel, rawData);
		if (!client.revoked) sendWs(client.ws, { type: "result", id, ok: true, data });
	} catch (error) {
		if (client.revoked) return;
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
	remoteAddress: string | undefined,
	cookieToken: string,
	msg: Record<string, unknown>,
): ActiveMobileClient | null {
	if (msg.type !== "hello") {
		ws.close(4001, "hello_required");
		return null;
	}
	const token = typeof msg.token === "string" && msg.token.length > 0 ? msg.token : cookieToken;
	if (!token) {
		ws.close(4001, "hello_required");
		return null;
	}
	const device = deps.store.authenticateToken(token, deps.now());
	if (!device) {
		ws.close(4001, "invalid_token");
		return null;
	}
	const client: ActiveMobileClient = {
		ws,
		deviceId: device.id,
		slotId: counters.nextSlot++,
		remoteAddress,
		alive: true,
		revoked: false,
	};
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
	void deps.store.touchDevice(device.id, deps.now()).catch(() => undefined);
	deps.onClientsChanged();
	return client;
}

function hasForbiddenQueryCredential(reqUrl: string | undefined): boolean {
	try {
		const url = new URL(reqUrl ?? "/mobile/ws", "http://127.0.0.1");
		for (const key of url.searchParams.keys()) {
			if (/token|auth/i.test(key)) return true;
		}
		return false;
	} catch {
		return true;
	}
}

function closeClientFirmly(client: ActiveMobileClient, code: number, reason: string): void {
	client.revoked = true;
	client.ws.close(code, reason);
	const timer = setTimeout(() => {
		if (client.ws.readyState !== WebSocket.CLOSED) client.ws.terminate();
	}, REVOKE_TERMINATE_MS);
	timer.unref();
}

function attachMobileClient(
	deps: WsHubDeps,
	clients: Set<ActiveMobileClient>,
	ring: BufferedEvent[],
	counters: { seq: number; nextSlot: number },
	ws: WebSocket,
	req: IncomingMessage,
): void {
	if (hasForbiddenQueryCredential(req.url)) {
		ws.close(4002, "token_in_query_forbidden");
		return;
	}
	const remoteAddress = req.socket.remoteAddress;
	const cookieToken = extractSameOriginMobileCookie(req);
	const holder: { client: ActiveMobileClient | null } = { client: null };
	const authTimer = setTimeout(() => {
		if (!holder.client) ws.close(4001, "auth_timeout");
	}, AUTH_TIMEOUT_MS);
	ws.on("pong", () => {
		if (holder.client) holder.client.alive = true;
	});
	ws.on("close", () => {
		clearTimeout(authTimer);
		if (holder.client && clients.delete(holder.client)) deps.onClientsChanged();
	});
	ws.on("message", (raw) => {
		const msg = parseJsonObject(raw);
		if (!msg) return;
		if (!holder.client) {
			clearTimeout(authTimer);
			holder.client = authenticateHello(deps, clients, ring, counters, ws, remoteAddress, cookieToken, msg);
			return;
		}
		if (holder.client.revoked || !clients.has(holder.client)) return;
		if (msg.type === "invoke") void dispatchMobileInvoke(deps, clients, holder.client, msg);
	});
}

/** 管理移动端 WebSocket 连接生命周期、首帧 hello 鉴权、512 环形事件补发与 invoke 硬策略分发。 */
export function createMobileWsHub(deps: WsHubDeps): MobileWsHub {
	const clients = new Set<ActiveMobileClient>();
	const ring: BufferedEvent[] = [];
	const counters = { seq: 0, nextSlot: 1 };

	return {
		attach: (ws, req) => attachMobileClient(deps, clients, ring, counters, ws, req),
		broadcast(channel, payload) {
			if (isMobileBroadcastBlocked(channel)) return;
			const safePayload = redactMobileBroadcastPayload(channel, payload);
			const entry: BufferedEvent = { seq: ++counters.seq, channel, payload: safePayload };
			ring.push(entry);
			if (ring.length > EVENT_RING_CAPACITY) ring.shift();
			for (const client of clients) sendWs(client.ws, { type: "event", ...entry });
		},
		broadcastMode(accessMode) {
			for (const client of clients) sendWs(client.ws, { type: "mode", accessMode });
		},
		enforceChannels(channels) {
			let removed = false;
			for (const client of [...clients]) {
				if (!isRemoteIpAllowed(client.remoteAddress, channels)) {
					clients.delete(client);
					closeClientFirmly(client, 4003, "channel_disabled");
					removed = true;
				}
			}
			if (removed) deps.onClientsChanged();
		},
		disconnectDevice(deviceId) {
			for (const client of [...clients]) {
				if (client.deviceId === deviceId) {
					clients.delete(client);
					closeClientFirmly(client, 4001, "device_revoked");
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
