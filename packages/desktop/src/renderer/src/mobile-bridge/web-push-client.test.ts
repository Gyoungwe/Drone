// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@capacitor/core", () => ({
	Capacitor: {
		isNativePlatform: () => false,
		getPlatform: () => "web",
	},
}));

vi.mock("./device-credentials", () => ({
	loadMobileCredentials: vi.fn(async () => ({
		gatewayOrigin: "https://mac.tail.ts.net",
		deviceToken: "tok-1",
		deviceName: "iPhone",
	})),
}));

import { subscribeWebPush } from "./web-push-client";

function toBase64Url(bytes: Uint8Array): string {
	let bin = "";
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

beforeEach(() => {
	Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
	Object.defineProperty(window, "PushManager", { value: class {}, configurable: true });
	vi.stubGlobal("Notification", {
		permission: "granted",
		requestPermission: vi.fn(async () => "granted"),
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("web-push-client VAPID key rotation", () => {
	it("unsubscribes stale push subscription when applicationServerKey differs and re-subscribes with new key", async () => {
		const oldKey = new Uint8Array([1, 2, 3, 4]);
		const newKey = new Uint8Array([9, 8, 7, 6]);
		const unsubscribe = vi.fn(async () => true);
		const oldSub = {
			endpoint: "https://push.example/old",
			options: { applicationServerKey: oldKey.buffer },
			unsubscribe,
			toJSON: () => ({ endpoint: "https://push.example/old", keys: { p256dh: "old-p", auth: "old-a" } }),
		};
		const newSub = {
			endpoint: "https://push.example/new",
			options: { applicationServerKey: newKey.buffer },
			unsubscribe: vi.fn(async () => true),
			toJSON: () => ({ endpoint: "https://push.example/new", keys: { p256dh: "new-p", auth: "new-a" } }),
		};
		const subscribe = vi.fn(async () => newSub);
		const reg = {
			pushManager: {
				getSubscription: vi.fn(async () => oldSub),
				subscribe,
			},
		};
		Object.defineProperty(navigator, "serviceWorker", {
			value: {
				getRegistration: vi.fn(async () => reg),
				register: vi.fn(async () => reg),
			},
			configurable: true,
		});

		const fetchMock = vi.fn(async (url: string) => {
			if (url.endsWith("/vapid-public-key")) {
				return {
					ok: true,
					status: 200,
					json: async () => ({ enabled: true, publicKey: toBase64Url(newKey) }),
				};
			}
			return { ok: true, status: 200, json: async () => ({ ok: true }) };
		});
		vi.stubGlobal("fetch", fetchMock);

		const status = await subscribeWebPush();
		expect(status.subscribed).toBe(true);
		expect(unsubscribe).toHaveBeenCalledTimes(1);
		expect(subscribe).toHaveBeenCalledTimes(1);
		expect(fetchMock).toHaveBeenCalledWith(
			"https://mac.tail.ts.net/mobile/push/subscribe",
			expect.objectContaining({
				body: expect.stringContaining("https://push.example/new"),
			}),
		);
	});
});
