import { randomBytes, webcrypto } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { channelOf, PermissionsContract } from "@drone/shared";
import { afterEach, describe, expect, it } from "vitest";
import { MOBILE_TOKEN_COOKIE } from "./http-routes";
import { createMobileGateway, type MobileGateway } from "./server";
import { validatePushEndpoint } from "./web-push";

const tempDirs: string[] = [];
const activeGateways: MobileGateway[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "drone-web-push-sec-"));
	tempDirs.push(dir);
	return dir;
}

async function generateClientPushKeys(): Promise<{ p256dh: string; auth: string }> {
	const pair = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
		"deriveBits",
	]);
	const raw = new Uint8Array(await webcrypto.subtle.exportKey("raw", pair.publicKey));
	return {
		p256dh: Buffer.from(raw).toString("base64url"),
		auth: randomBytes(16).toString("base64url"),
	};
}

async function pairDevice(
	base: string,
	otp: string,
	deviceName: string,
	platform: string,
): Promise<{ deviceId: string; deviceToken: string }> {
	const resp = await fetch(`${base}/mobile/pair`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ otp, deviceName, platform }),
	});
	return (await resp.json()) as { deviceId: string; deviceToken: string };
}

function authJsonHeaders(token: string): Record<string, string> {
	return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

function postPushJson(base: string, path: string, token: string, payload: unknown): Promise<Response> {
	return fetch(`${base}${path}`, {
		method: "POST",
		headers: authJsonHeaders(token),
		body: JSON.stringify(payload),
	});
}

async function startTestGateway(delivered: string[]) {
	const dir = await makeTempDir();
	const gateway = createMobileGateway({
		storePath: join(dir, "mobile-gateway.json"),
		preferredPort: 0,
		getAllowedRoots: async () => [dir],
		pushFetch: async (input) => {
			delivered.push(typeof input === "string" ? input : input.toString());
			return new Response(null, { status: 201 });
		},
	});
	activeGateways.push(gateway);
	const state = await gateway.start();
	return { gateway, state, base: `http://127.0.0.1:${state.port}` };
}

afterEach(async () => {
	while (activeGateways.length > 0) {
		await activeGateways.pop()?.dispose();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("validatePushEndpoint (SSRF hardening)", () => {
	it("accepts public HTTPS push service endpoints", () => {
		expect(validatePushEndpoint("https://fcm.googleapis.com/fcm/send/abc123")).toBe(
			"https://fcm.googleapis.com/fcm/send/abc123",
		);
		expect(validatePushEndpoint("https://web.push.apple.com/QABCD123")).toBe(
			"https://web.push.apple.com/QABCD123",
		);
	});

	it("rejects non-HTTPS, loopback, private, link-local, .local, and credentialed URLs", () => {
		const rejected = [
			"http://fcm.googleapis.com/fcm/send/abc",
			"https://localhost/push",
			"https://sub.localhost/push",
			"https://printer.local/push",
			"https://127.0.0.1/push",
			"https://10.0.0.5/push",
			"https://172.16.1.2/push",
			"https://192.168.1.20/push",
			"https://169.254.169.254/latest/meta-data",
			"https://0.0.0.0/push",
			"https://[::1]/push",
			"https://[fe80::1]/push",
			"https://[fd00::1]/push",
			"https://[::ffff:127.0.0.1]/push",
			"https://[::ffff:7f00:1]/push",
			"https://[::ffff:0:127.0.0.1]/push",
			"https://[64:ff9b::127.0.0.1]/push",
			"https://[64:ff9b:1::10.0.0.1]/push",
			"https://[::127.0.0.1]/push",
			"https://[2002:7f00:0001::]/push",
			"https://[100::1]/push",
			"https://[fec0::1]/push",
			"https://[2001:db8::1]/push",
			"https://0x7f000001/push",
			"https://2130706433/push",
			"https://100.64.0.1/push",
			"https://198.18.0.1/push",
			"https://localhost./push",
			"https://user:pass@fcm.googleapis.com/fcm/send/abc",
			`https://fcm.googleapis.com/fcm/send/${"a".repeat(2050)}`,
		];
		for (const url of rejected) {
			expect(validatePushEndpoint(url), `should reject ${url}`).toBeNull();
		}
	});
});

describe("MobileGateway Web Push HTTP security", () => {
	it("enforces auth, cross-device isolation, SSRF rejection, and revokeDevice cascade over HTTP", async () => {
		const delivered: string[] = [];
		const { gateway, state, base } = await startTestGateway(delivered);

		expect((await fetch(`${base}/mobile/push/vapid-public-key`)).status).toBe(401);
		expect((await fetch(`${base}/mobile/push/subscribe`, { method: "POST", body: "{}" })).status).toBe(401);
		expect((await fetch(`${base}/mobile/push/unsubscribe`, { method: "POST", body: "{}" })).status).toBe(401);

		const devA = await pairDevice(base, state.pairing.otp, "iPhone A", "ios-web");
		const devB = await pairDevice(base, gateway.refreshOtp().pairing.otp, "Android B", "android-web");

		const keyResp = await fetch(`${base}/mobile/push/vapid-public-key`, {
			headers: { authorization: `Bearer ${devA.deviceToken}` },
		});
		expect(keyResp.status).toBe(200);
		expect(((await keyResp.json()) as { enabled: boolean }).enabled).toBe(true);

		const keys = await generateClientPushKeys();
		const evilResp = await postPushJson(base, "/mobile/push/subscribe", devA.deviceToken, {
			endpoint: "https://127.0.0.1/evil",
			keys,
		});
		expect(evilResp.status).toBe(400);

		const endpointA = "https://web.push.apple.com/device-a-sub";
		expect(
			(await postPushJson(base, "/mobile/push/subscribe", devA.deviceToken, { endpoint: endpointA, keys }))
				.status,
		).toBe(200);
		expect(
			(await postPushJson(base, "/mobile/push/subscribe", devB.deviceToken, { endpoint: endpointA, keys }))
				.status,
		).toBe(403);
		const unsubByB = await postPushJson(base, "/mobile/push/unsubscribe", devB.deviceToken, {
			endpoint: endpointA,
		});
		expect(await unsubByB.json()).toEqual({ ok: true, removed: false });

		await gateway.revokeDevice(devA.deviceId);
		gateway.broadcast(channelOf(PermissionsContract, "askRequest"), { requestId: "req-1" });
		await new Promise((r) => setTimeout(r, 50));
		expect(delivered).toHaveLength(0);
	});

	it("blocks cross-site Cookie requests and allows same-origin Cookie in readonly mode", async () => {
		const { gateway, state, base } = await startTestGateway([]);
		const dev = await pairDevice(base, state.pairing.otp, "iPhone Readonly", "ios-web");
		await gateway.setPrefs({ accessMode: "readonly" });
		const cookie = `${MOBILE_TOKEN_COOKIE}=${encodeURIComponent(dev.deviceToken)}`;
		const crossOrigin = await fetch(`${base}/mobile/push/vapid-public-key`, {
			headers: { cookie, origin: "https://evil.example" },
		});
		const crossSite = await fetch(`${base}/mobile/push/vapid-public-key`, {
			headers: { cookie, "sec-fetch-site": "cross-site" },
		});
		const sameOrigin = await fetch(`${base}/mobile/push/vapid-public-key`, {
			headers: { cookie, origin: base, "sec-fetch-site": "same-origin" },
		});
		expect(crossOrigin.status).toBe(401);
		expect(crossSite.status).toBe(401);
		expect(sameOrigin.status).toBe(200);
	});
});

describe("Service Worker notificationclick open-redirect defense", () => {
	it("clamps protocol-relative, backslash, javascript:, and external URLs to same-origin root", async () => {
		const swPath = resolve(import.meta.dirname, "../../renderer/public/sw.js");
		const code = await readFile(swPath, "utf8");
		const listeners = new Map<string, (event: Record<string, unknown>) => void>();
		const opened: string[] = [];
		const sandbox = {
			URL,
			self: {
				location: { origin: "https://drone.ts.net" },
				skipWaiting: () => undefined,
				clients: {
					claim: async () => undefined,
					matchAll: async () => [],
					openWindow: async (url: string) => {
						opened.push(url);
					},
				},
				registration: { showNotification: async () => undefined },
				addEventListener: (type: string, fn: (event: Record<string, unknown>) => void) =>
					listeners.set(type, fn),
			},
		};
		runInNewContext(code, sandbox);
		const onClick = listeners.get("notificationclick");
		expect(onClick).toBeDefined();
		const cases = [
			["//evil.com/phish", "https://drone.ts.net/"],
			["/\\evil.com/phish", "https://drone.ts.net/"],
			["javascript:alert(1)", "https://drone.ts.net/"],
			["https://evil.com/steal", "https://drone.ts.net/"],
			["/?view=inbox", "https://drone.ts.net/?view=inbox"],
		] as const;
		for (const [input, expected] of cases) {
			opened.length = 0;
			let pending: Promise<unknown> = Promise.resolve();
			onClick?.({
				notification: { close: () => undefined, data: { url: input } },
				waitUntil: (p: Promise<unknown>) => {
					pending = p;
				},
			});
			await pending;
			expect(opened, `input ${input}`).toEqual([expected]);
		}
	});
});
