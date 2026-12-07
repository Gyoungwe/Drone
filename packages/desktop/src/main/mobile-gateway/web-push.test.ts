import { randomBytes, webcrypto } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	ComputeContract,
	channelOf,
	ItemsContract,
	PermissionsContract,
	SessionsContract,
} from "@drone/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createPushEventThrottle, extractPushNotificationFromBroadcast } from "./push-events";
import { createMobileWebPushService } from "./web-push";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "drone-web-push-"));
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

function createMockPushFetch(
	responses: number[],
	captured: {
		url: string;
		headers: Headers;
		bodyLen: number;
		redirect: string | undefined;
		hasSignal: boolean;
	}[],
): typeof fetch {
	return async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		captured.push({
			url,
			headers: new Headers(init?.headers),
			bodyLen: init?.body instanceof Uint8Array ? init.body.byteLength : 0,
			redirect: init?.redirect,
			hasSignal: Boolean(init?.signal),
		});
		return new Response(null, { status: responses.shift() ?? 201 });
	};
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("extractPushNotificationFromBroadcast & throttle", () => {
	it("maps critical research events to strictly sanitized notifications without leaking payload secrets", () => {
		const secret = "TOP_SECRET_VAULT_CONTENT_12345";
		const sessionNote = extractPushNotificationFromBroadcast(channelOf(SessionsContract, "event"), {
			sessionId: "s-1",
			event: { type: "agent_end", text: secret },
		});
		expect(sessionNote?.tag).toBe("session-done");
		expect(JSON.stringify(sessionNote)).not.toContain(secret);

		const computeNote = extractPushNotificationFromBroadcast(channelOf(ComputeContract, "jobUpdated"), {
			id: "j-1",
			hostId: "hpc-1",
			state: "succeeded",
			publicSummary: secret,
		});
		expect(computeNote?.tag).toBe("compute-job-completed");
		expect(JSON.stringify(computeNote)).not.toContain(secret);

		expect(
			extractPushNotificationFromBroadcast(channelOf(ComputeContract, "jobUpdated"), {
				id: "j-2",
				hostId: "hpc-1",
				state: "failed",
			})?.tag,
		).toBe("compute-job-failed");

		expect(
			extractPushNotificationFromBroadcast(channelOf(SessionsContract, "event"), {
				sessionId: "s-1",
				event: { type: "agent_end", willRetry: true },
			}),
		).toBeNull();

		const askNote = extractPushNotificationFromBroadcast(channelOf(PermissionsContract, "askRequest"), {
			requestId: "r-1",
			question: secret,
		});
		expect(askNote?.tag).toBe("ask-user");
		expect(JSON.stringify(askNote)).not.toContain(secret);

		const permNote = extractPushNotificationFromBroadcast(
			channelOf(PermissionsContract, "permissionRequest"),
			{
				requestId: "p-1",
				command: secret,
			},
		);
		expect(permNote?.tag).toBe("permission-request");
		expect(JSON.stringify(permNote)).not.toContain(secret);

		const itemNote = extractPushNotificationFromBroadcast(channelOf(ItemsContract, "changed"), {
			reason: "needs_you",
			itemId: "i-1",
		});
		expect(itemNote?.tag).toBe("items-needs-you");
		expect(JSON.stringify(itemNote)).not.toContain(secret);

		expect(
			extractPushNotificationFromBroadcast(channelOf(SessionsContract, "event"), {
				sessionId: "s-1",
				event: { type: "message_update" },
			}),
		).toBeNull();
	});

	it("throttles repeated notifications with the same tag within the cooldown window", () => {
		const clock = { now: 1_000 };
		const throttle = createPushEventThrottle(15_000, () => clock.now);
		expect(throttle.shouldSend("session-done")).toBe(true);
		expect(throttle.shouldSend("session-done")).toBe(false);
		expect(throttle.shouldSend("ask-user")).toBe(true);
		clock.now += 15_000;
		expect(throttle.shouldSend("session-done")).toBe(true);
	});
});

describe("MobileWebPushService persistence & RFC 8291/8292 delivery", () => {
	it("persists VAPID keys with 0o600 permissions, encrypts RFC 8291/8292 payloads, and evicts 410", async () => {
		const dir = await makeTempDir();
		const storePath = join(dir, "mobile-gateway.json");
		const captured: {
			url: string;
			headers: Headers;
			bodyLen: number;
			redirect: string | undefined;
			hasSignal: boolean;
		}[] = [];
		const mockFetch = createMockPushFetch([201, 302, 410], captured);

		const service1 = createMobileWebPushService({ storePath, fetchImpl: mockFetch });
		await Promise.all([service1.init(), service1.init()]);
		const pubKey1 = service1.getPublicKey();
		expect(pubKey1.length).toBeGreaterThan(40);
		if (process.platform !== "win32") expect((await stat(service1.filePath)).mode & 0o777).toBe(0o600);

		const service2 = createMobileWebPushService({ storePath, fetchImpl: mockFetch });
		await service2.init();
		expect(service2.getPublicKey()).toBe(pubKey1);

		const keys = await generateClientPushKeys();
		const endpoint = "https://fcm.googleapis.com/fcm/send/device-a-token";
		expect(
			await service2.subscribe("dev-a", {
				endpoint,
				keys: { p256dh: "aaaaaaaaaaaaaaaa", auth: "bbbbbbbbbbbbbbbb" },
			}),
		).toEqual({ ok: false, status: 400, error: "invalid_push_keys" });
		expect(await service2.subscribe("dev-a", { endpoint, keys })).toEqual({ ok: true });

		const note = { tag: "session-done", title: "Drone", body: "Done", url: "/?view=chat" };
		expect(await service2.sendPushToAll(note)).toEqual({ sent: 1, failed: 0, removed: 0 });
		expect(captured[0]?.headers.get("content-encoding")).toBe("aes128gcm");
		expect(captured[0]?.headers.get("authorization")).toMatch(/^vapid t=.+, k=.+$/);
		expect(captured[0]?.bodyLen).toBeGreaterThan(100);
		expect(captured[0]?.redirect).toBe("manual");
		expect(captured[0]?.hasSignal).toBe(true);

		expect(await service2.sendPushToAll(note)).toEqual({ sent: 0, failed: 1, removed: 0 });
		expect(await service2.sendPushToAll(note)).toEqual({ sent: 0, failed: 1, removed: 1 });
		expect(service2.listSubscriptions()).toHaveLength(0);
	});

	it("recovers safely with 0o600 permissions when mobile-web-push.json is corrupted", async () => {
		const dir = await makeTempDir();
		const storePath = join(dir, "mobile-gateway.json");
		const pushFile = join(dirname(storePath), "mobile-web-push.json");
		await writeFile(pushFile, "{corrupted-json", "utf8");
		const service = createMobileWebPushService({ storePath });
		await service.init();
		expect(service.getPublicKey().length).toBeGreaterThan(40);
		if (process.platform !== "win32") expect((await stat(pushFile)).mode & 0o777).toBe(0o600);
	});
});
