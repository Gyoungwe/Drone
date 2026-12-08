import { App as CapacitorApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import type { IpcTransportLike, MobileAccessMode } from "@drone/shared";
import { detectMobileClientInfo } from "./device-credentials";

export type MobileConnectionState = "connecting" | "connected" | "reconnecting" | "revoked" | "disconnected";

/** 服务端明确拒绝或吊销设备令牌时抛出的鉴权错误（与普通网络不可达严格区分）。 */
export class MobileAuthError extends Error {
	readonly code = "AUTH_INVALID" as const;

	constructor(message: string) {
		super(message);
		this.name = "MobileAuthError";
	}
}

export function isMobileAuthError(error: unknown): boolean {
	return (
		error instanceof MobileAuthError ||
		(typeof error === "object" && error !== null && (error as { code?: unknown }).code === "AUTH_INVALID")
	);
}

export interface MobileWsTransportOptions {
	gatewayOrigin: string;
	deviceToken: string;
	onAccessModeChanged?: (mode: MobileAccessMode) => void;
	onConnectionStateChanged?: (state: MobileConnectionState) => void;
	onAuthRevoked?: () => void;
}

export interface MobileWsTransport extends IpcTransportLike {
	connect(): Promise<{ deviceId: string; accessMode: MobileAccessMode }>;
	disconnect(): void;
}

interface PendingCall {
	channel: string;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

type EventListener = (event: unknown, payload: unknown) => void;

interface TransportState {
	ws: WebSocket | null;
	nextId: number;
	lastSeq: number;
	disposed: boolean;
	revoked: boolean;
	reconnectAttempt: number;
	reconnectTimer: ReturnType<typeof setTimeout> | null;
	ready: boolean;
	cleanupLifecycle: (() => void) | null;
}

const RECONNECT_DELAYS_MS = [300, 1000, 2000, 4000];
const DEFAULT_INVOKE_TIMEOUT_MS = 30_000;

/** 将桌面端 drone-html://<token>/<path> 重写为网关 HTTP 预览地址，兼容移动 WebView。 */
export function rewriteHtmlPreviewUrl(rawUrl: unknown, gatewayOrigin: string): unknown {
	if (typeof rawUrl !== "string" || !rawUrl.startsWith("drone-html://")) return rawUrl;
	const withoutScheme = rawUrl.slice("drone-html://".length);
	const base = gatewayOrigin.replace(/\/+$/, "");
	return `${base}/mobile/html-preview/${withoutScheme}`;
}

function toWsUrl(gatewayOrigin: string): string {
	const url = new URL("/mobile/ws", gatewayOrigin);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.toString();
}

function buildInvokeError(raw: unknown): Error {
	if (typeof raw === "object" && raw !== null) {
		const rec = raw as Record<string, unknown>;
		const err = new Error(typeof rec.message === "string" ? rec.message : "Mobile gateway error") as Error & {
			code?: string;
			uiError?: unknown;
		};
		if (typeof rec.code === "string") err.code = rec.code;
		if (rec.uiError !== undefined) err.uiError = rec.uiError;
		return err;
	}
	return new Error("Mobile gateway error");
}

function parseWsMessage(raw: unknown): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(String(raw));
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function handleWsMessage(
	msg: Record<string, unknown>,
	state: TransportState,
	options: MobileWsTransportOptions,
	listeners: Map<string, Set<EventListener>>,
	pending: Map<number, PendingCall>,
	onWelcome: (info: { deviceId: string; accessMode: MobileAccessMode }) => void,
): void {
	if (msg.type === "welcome") {
		state.ready = true;
		state.reconnectAttempt = 0;
		if (typeof msg.currentSeq === "number") state.lastSeq = Math.max(state.lastSeq, msg.currentSeq);
		const accessMode: MobileAccessMode = msg.accessMode === "readonly" ? "readonly" : "collaborate";
		options.onAccessModeChanged?.(accessMode);
		options.onConnectionStateChanged?.("connected");
		onWelcome({ deviceId: typeof msg.deviceId === "string" ? msg.deviceId : "", accessMode });
		return;
	}
	if (msg.type === "mode" && (msg.accessMode === "readonly" || msg.accessMode === "collaborate")) {
		options.onAccessModeChanged?.(msg.accessMode);
		return;
	}
	if (msg.type === "event" && typeof msg.channel === "string") {
		if (typeof msg.seq === "number") state.lastSeq = Math.max(state.lastSeq, msg.seq);
		const set = listeners.get(msg.channel);
		if (set) {
			for (const fn of set) fn({}, msg.payload);
		}
		return;
	}
	if (msg.type === "result" && typeof msg.id === "number") {
		const call = pending.get(msg.id);
		if (!call) return;
		pending.delete(msg.id);
		clearTimeout(call.timer);
		if (msg.ok) {
			const data =
				call.channel === "app:htmlPreviewUrl"
					? rewriteHtmlPreviewUrl(msg.data, options.gatewayOrigin)
					: msg.data;
			call.resolve(data);
		} else {
			call.reject(buildInvokeError(msg.error));
		}
	}
}

function attachLifecycleReconnect(state: TransportState, reconnectNow: () => void): () => void {
	const onVisibility = () => {
		if (typeof document !== "undefined" && document.visibilityState === "visible") reconnectNow();
	};
	if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
	let disposed = false;
	let capHandle: { remove: () => Promise<void> } | null = null;
	if (Capacitor.isNativePlatform()) {
		void CapacitorApp.addListener("appStateChange", ({ isActive }) => {
			if (isActive) reconnectNow();
		})
			.then((handle) => {
				if (disposed) {
					void handle.remove();
					return;
				}
				capHandle = handle;
			})
			.catch(() => undefined);
	}
	return () => {
		disposed = true;
		if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
		void capHandle?.remove();
		capHandle = null;
		state.cleanupLifecycle = null;
	};
}

function openTransportSocket(
	wsUrl: string,
	state: TransportState,
	options: MobileWsTransportOptions,
	listeners: Map<string, Set<EventListener>>,
	pending: Map<number, PendingCall>,
	clientInfo: { platform: string; deviceName: string },
	rejectPending: (reason: string) => void,
	scheduleReconnect: () => void,
): Promise<{ deviceId: string; accessMode: MobileAccessMode }> {
	return new Promise((resolve, reject) => {
		if (state.disposed || state.revoked) {
			reject(new Error("Mobile transport is closed"));
			return;
		}
		options.onConnectionStateChanged?.(state.reconnectAttempt > 0 ? "reconnecting" : "connecting");
		const ws = new WebSocket(wsUrl);
		state.ws = ws;
		let settled = false;
		ws.addEventListener("open", () => {
			if (state.ws !== ws) return;
			ws.send(
				JSON.stringify({ type: "hello", token: options.deviceToken, lastSeq: state.lastSeq, clientInfo }),
			);
		});
		ws.addEventListener("message", (event) => {
			if (state.ws !== ws) return;
			const msg = parseWsMessage(event.data);
			if (!msg) return;
			handleWsMessage(msg, state, options, listeners, pending, (welcome) => {
				if (!settled) {
					settled = true;
					resolve(welcome);
				}
			});
		});
		ws.addEventListener("error", () => {
			if (state.ws !== ws) return;
		});
		ws.addEventListener("close", (event) => {
			if (state.ws !== ws) {
				if (!settled) {
					settled = true;
					reject(new Error("Superseded mobile gateway connection closed"));
				}
				return;
			}
			state.ready = false;
			rejectPending("Mobile gateway connection closed");
			if (event.code === 4001 || event.code === 4002 || event.code === 4401) {
				state.revoked = true;
				options.onConnectionStateChanged?.("revoked");
				options.onAuthRevoked?.();
				if (!settled) {
					settled = true;
					reject(new MobileAuthError("Device authorization revoked or invalid"));
				}
				return;
			}
			if (!settled) {
				settled = true;
				reject(new Error("Unable to connect to Mobile Gateway"));
				return;
			}
			scheduleReconnect();
		});
	});
}

function createInitialTransportState(): TransportState {
	return {
		ws: null,
		nextId: 1,
		lastSeq: 0,
		disposed: false,
		revoked: false,
		reconnectAttempt: 0,
		reconnectTimer: null,
		ready: false,
		cleanupLifecycle: null,
	};
}

function sendWsInvoke(
	state: TransportState,
	pending: Map<number, PendingCall>,
	channel: string,
	args: unknown[],
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		if (!state.ws || !state.ready || state.ws.readyState !== WebSocket.OPEN) {
			reject(new Error("Mobile gateway is not connected"));
			return;
		}
		const id = state.nextId++;
		const timer = setTimeout(() => {
			if (!pending.delete(id)) return;
			reject(new Error(`Mobile gateway invoke timeout: ${channel}`));
		}, DEFAULT_INVOKE_TIMEOUT_MS);
		pending.set(id, { channel, resolve, reject, timer });
		state.ws.send(JSON.stringify({ type: "invoke", id, channel, args }));
	});
}

/** 创建基于 WebSocket 的 IpcTransportLike：支持首帧 hello、断线补帧与前后台瞬时重连。 */
export function createMobileWsTransport(options: MobileWsTransportOptions): MobileWsTransport {
	const listeners = new Map<string, Set<EventListener>>();
	const pending = new Map<number, PendingCall>();
	const wsUrl = toWsUrl(options.gatewayOrigin);
	const clientInfo = detectMobileClientInfo();
	const state = createInitialTransportState();
	const rejectPending = (reason: string) => {
		for (const call of pending.values()) {
			clearTimeout(call.timer);
			call.reject(new Error(reason));
		}
		pending.clear();
	};
	const scheduleReconnect = () => {
		if (state.disposed || state.revoked || state.reconnectTimer) return;
		options.onConnectionStateChanged?.("reconnecting");
		const delay =
			RECONNECT_DELAYS_MS[Math.min(state.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ?? 4000;
		state.reconnectAttempt += 1;
		state.reconnectTimer = setTimeout(() => {
			state.reconnectTimer = null;
			void openSocket().catch(() => undefined);
		}, delay);
	};
	const openSocket = () =>
		openTransportSocket(
			wsUrl,
			state,
			options,
			listeners,
			pending,
			clientInfo,
			rejectPending,
			scheduleReconnect,
		);
	const reconnectNow = () => {
		if (state.disposed || state.revoked) return;
		if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING))
			return;
		if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
		state.reconnectTimer = null;
		state.reconnectAttempt = 0;
		void openSocket().catch(() => undefined);
	};

	return {
		connect: () => {
			if (!state.cleanupLifecycle) state.cleanupLifecycle = attachLifecycleReconnect(state, reconnectNow);
			return openSocket();
		},
		disconnect: () => {
			state.disposed = true;
			if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
			state.reconnectTimer = null;
			state.cleanupLifecycle?.();
			state.ws?.close(1000, "client_disconnect");
			state.ws = null;
			rejectPending("Mobile transport disconnected");
			options.onConnectionStateChanged?.("disconnected");
		},
		invoke: (channel, ...args) => sendWsInvoke(state, pending, channel, args),
		on: (channel, listener) => {
			const set = listeners.get(channel) ?? new Set<EventListener>();
			set.add(listener);
			listeners.set(channel, set);
		},
		removeListener: (channel, listener) => {
			listeners.get(channel)?.delete(listener);
		},
	};
}
