import { Capacitor } from "@capacitor/core";
import { loadMobileCredentials } from "./device-credentials";

export type WebPushStateKind =
	| "desktop-ignored"
	| "ios-needs-install"
	| "unsupported"
	| "ready"
	| "subscribed"
	| "denied";

export interface WebPushClientStatus {
	kind: WebPushStateKind;
	permission: NotificationPermission | "unsupported";
	subscribed: boolean;
}

function isElectronRenderer(): boolean {
	if (typeof navigator === "undefined") return false;
	return /\bElectron\//i.test(navigator.userAgent);
}

function isIosSafariBrowser(): boolean {
	if (typeof navigator === "undefined" || typeof window === "undefined") return false;
	const ua = navigator.userAgent;
	const isIos = /iPhone|iPad|iPod/i.test(ua);
	if (!isIos) return false;
	const standalone =
		window.matchMedia?.("(display-mode: standalone)")?.matches === true ||
		Boolean((navigator as { standalone?: boolean }).standalone);
	return !standalone;
}

function isSecureWebPushContext(): boolean {
	if (typeof window === "undefined") return false;
	return Boolean(window.isSecureContext);
}

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
	const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
	const base64 = (base64Url + padding).replaceAll("-", "+").replaceAll("_", "/");
	const raw = atob(base64);
	const buffer = new ArrayBuffer(raw.length);
	const bytes = new Uint8Array(buffer);
	for (let i = 0; i < raw.length; i += 1) {
		bytes[i] = raw.charCodeAt(i);
	}
	return bytes;
}

async function resolveAuthContext(): Promise<{ origin: string; headers: Record<string, string> }> {
	const creds = await loadMobileCredentials();
	const origin = (
		creds?.gatewayOrigin || (typeof window !== "undefined" ? window.location.origin : "")
	).replace(/\/+$/, "");
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (creds?.deviceToken) headers.authorization = `Bearer ${creds.deviceToken}`;
	return { origin, headers };
}

async function ensureServiceWorkerRegistration(): Promise<ServiceWorkerRegistration | null> {
	if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
	try {
		const existing = await navigator.serviceWorker.getRegistration("/");
		if (existing) return existing;
		return await navigator.serviceWorker.register("/sw.js", { scope: "/" });
	} catch {
		return null;
	}
}

/** 检测当前移动端/浏览器环境的 Web Push 能力与订阅状态（Electron 桌面端自动忽略，不注册 SW）。 */
export async function getWebPushStatus(): Promise<WebPushClientStatus> {
	if (typeof window === "undefined" || isElectronRenderer() || Capacitor.isNativePlatform()) {
		return { kind: "desktop-ignored", permission: "unsupported", subscribed: false };
	}
	if (isIosSafariBrowser()) {
		return { kind: "ios-needs-install", permission: "default", subscribed: false };
	}
	const supported =
		isSecureWebPushContext() &&
		"serviceWorker" in navigator &&
		"PushManager" in window &&
		typeof Notification !== "undefined";
	if (!supported) {
		return { kind: "unsupported", permission: "unsupported", subscribed: false };
	}
	const permission = Notification.permission;
	if (permission === "denied") {
		return { kind: "denied", permission, subscribed: false };
	}
	const reg = await ensureServiceWorkerRegistration();
	if (!reg) {
		return { kind: "unsupported", permission, subscribed: false };
	}
	const existing = await reg.pushManager.getSubscription().catch(() => null);
	return {
		kind: existing ? "subscribed" : "ready",
		permission,
		subscribed: Boolean(existing),
	};
}

function applicationServerKeyMatches(
	existingKey: ArrayBuffer | ArrayBufferView | null | undefined,
	expected: Uint8Array,
): boolean {
	if (!existingKey) return false;
	const current =
		existingKey instanceof ArrayBuffer
			? new Uint8Array(existingKey)
			: new Uint8Array(existingKey.buffer, existingKey.byteOffset, existingKey.byteLength);
	if (current.byteLength !== expected.byteLength) return false;
	for (let i = 0; i < expected.byteLength; i += 1) {
		if (current[i] !== expected[i]) return false;
	}
	return true;
}

/** 申请系统通知权限并向 Mobile Gateway 注册 Web Push 订阅。 */
export async function subscribeWebPush(): Promise<WebPushClientStatus> {
	const current = await getWebPushStatus();
	if (
		current.kind === "desktop-ignored" ||
		current.kind === "ios-needs-install" ||
		current.kind === "unsupported"
	) {
		return current;
	}
	const permission = await Notification.requestPermission();
	if (permission !== "granted") {
		return { kind: permission === "denied" ? "denied" : "ready", permission, subscribed: false };
	}
	const reg = await ensureServiceWorkerRegistration();
	if (!reg) return { kind: "unsupported", permission, subscribed: false };
	const { origin, headers } = await resolveAuthContext();
	const keyResp = await fetch(`${origin}/mobile/push/vapid-public-key`, {
		method: "GET",
		headers,
		credentials: "include",
	});
	if (!keyResp.ok) throw new Error(`push_vapid_fetch_failed_${keyResp.status}`);
	const keyBody = (await keyResp.json()) as { enabled?: boolean; publicKey?: string };
	if (!keyBody.enabled || !keyBody.publicKey) throw new Error("push_vapid_unavailable");

	const expectedKey = base64UrlToUint8Array(keyBody.publicKey);
	const existing = await reg.pushManager.getSubscription();
	let activeSub: PushSubscription | null = existing;
	if (existing && !applicationServerKeyMatches(existing.options?.applicationServerKey, expectedKey)) {
		await existing.unsubscribe();
		activeSub = null;
	}
	const subscription =
		activeSub ??
		(await reg.pushManager.subscribe({
			userVisibleOnly: true,
			applicationServerKey: expectedKey,
		}));
	const json = subscription.toJSON();
	if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
		throw new Error("push_subscription_keys_missing");
	}
	const subResp = await fetch(`${origin}/mobile/push/subscribe`, {
		method: "POST",
		headers,
		credentials: "include",
		body: JSON.stringify({
			endpoint: json.endpoint,
			keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
		}),
	});
	if (!subResp.ok) throw new Error(`push_subscribe_failed_${subResp.status}`);
	return { kind: "subscribed", permission: "granted", subscribed: true };
}

/** 退订当前浏览器的 Web Push 并同步通知 Mobile Gateway 清除订阅。 */
export async function unsubscribeWebPush(): Promise<WebPushClientStatus> {
	if (typeof window === "undefined" || isElectronRenderer() || Capacitor.isNativePlatform()) {
		return { kind: "desktop-ignored", permission: "unsupported", subscribed: false };
	}
	if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
		return { kind: "unsupported", permission: "unsupported", subscribed: false };
	}
	const reg = await navigator.serviceWorker.getRegistration("/").catch(() => undefined);
	const sub = await reg?.pushManager.getSubscription().catch(() => null);
	if (sub) {
		const endpoint = sub.endpoint;
		const { origin, headers } = await resolveAuthContext();
		await fetch(`${origin}/mobile/push/unsubscribe`, {
			method: "POST",
			headers,
			credentials: "include",
			body: JSON.stringify({ endpoint }),
		}).catch(() => undefined);
		await sub.unsubscribe().catch(() => undefined);
	}
	return getWebPushStatus();
}
