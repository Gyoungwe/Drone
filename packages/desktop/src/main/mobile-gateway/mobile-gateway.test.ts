import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AppContract,
	BotsContract,
	ComputeContract,
	channelOf,
	DecisionModelContract,
	ItemsContract,
	McpContract,
	MemoryContract,
	MobileLinkContract,
	PackagesContract,
	PermissionsContract,
	SessionsContract,
	SettingsContract,
} from "@drone/shared";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import { WebSocket } from "ws";
import type { RegisteredChannelHandler } from "../ipc/bind-contract";

vi.mock("electron", () => ({
	ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
	BrowserWindow: { fromWebContents: vi.fn(() => null) },
	protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
	net: { fetch: vi.fn() },
}));

import { createMobileGateway, type MobileGateway } from "./server";
import { hashDeviceToken } from "./store";

interface WsTestClient {
	ws: WebSocket;
	nextMessage: () => Promise<Record<string, unknown>>;
	waitClose: () => Promise<{ code: number; reason: string }>;
	invoke: (id: number, channel: string, args?: unknown[]) => Promise<Record<string, unknown>>;
}

function connectWs(url: string, headers?: Record<string, string>): Promise<WsTestClient> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, headers ? { headers } : undefined);
		const queue: Record<string, unknown>[] = [];
		const waiters: Array<(msg: Record<string, unknown>) => void> = [];
		let closed: { code: number; reason: string } | null = null;
		const closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

		ws.on("message", (raw) => {
			const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
			const waiter = waiters.shift();
			if (waiter) waiter(parsed);
			else queue.push(parsed);
		});
		ws.on("close", (code, reason) => {
			closed = { code, reason: reason.toString("utf8") };
			for (const w of closeWaiters.splice(0)) w(closed);
		});

		const client: WsTestClient = {
			ws,
			nextMessage: () => {
				const existing = queue.shift();
				return existing ? Promise.resolve(existing) : new Promise((res) => waiters.push(res));
			},
			waitClose: () => (closed ? Promise.resolve(closed) : new Promise((res) => closeWaiters.push(res))),
			async invoke(id, channel, args = []) {
				ws.send(JSON.stringify({ type: "invoke", id, channel, args }));
				for (;;) {
					const msg = await client.nextMessage();
					if (msg.type === "result" && msg.id === id) return msg;
				}
			},
		};
		ws.once("open", () => resolve(client));
		ws.once("error", reject);
	});
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setupGateway(options?: { nowRef?: { value: number } }) {
	const root = await mkdtemp(join(tmpdir(), "drone-mobile-gw-"));
	const projectDir = join(root, "trusted-project");
	const outsideDir = join(root, "outside");
	await mkdir(projectDir, { recursive: true });
	await mkdir(outsideDir, { recursive: true });
	await writeFile(join(projectDir, "paper.txt"), "0123456789ABCDEF", "utf8");
	await writeFile(join(outsideDir, "secret.txt"), "TOP-SECRET", "utf8");
	await symlink(join(outsideDir, "secret.txt"), join(projectDir, "escape-link.txt"));

	const storePath = join(root, "mobile-gateway.json");
	const nowRef = options?.nowRef ?? { value: 1_700_000_000_000 };
	const handlerCalls = new Map<string, Mock<RegisteredChannelHandler>>();
	const resolveHandler = (channel: string) => {
		let fn = handlerCalls.get(channel);
		if (!fn) {
			fn = vi.fn<RegisteredChannelHandler>(async (_event: unknown, ...args: unknown[]) => ({
				ok: true,
				channel,
				args,
			}));
			handlerCalls.set(channel, fn);
		}
		return fn;
	};

	const gateway: MobileGateway = createMobileGateway({
		storePath,
		preferredPort: 0,
		getAllowedRoots: async () => [projectDir],
		resolveHandler,
		now: () => nowRef.value,
	});
	const state = await gateway.start();
	cleanups.push(async () => {
		await gateway.dispose();
		await rm(root, { recursive: true, force: true });
	});

	return {
		gateway,
		storePath,
		projectDir,
		outsideDir,
		baseUrl: `http://127.0.0.1:${state.port}`,
		wsUrl: `ws://127.0.0.1:${state.port}/mobile/ws`,
	};
}

async function pairDevice(
	baseUrl: string,
	otp: string,
	deviceName = "Test Phone",
	platform = "ios",
	remember?: boolean,
) {
	const res = await fetch(`${baseUrl}/mobile/pair`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ otp, deviceName, platform, ...(remember !== undefined ? { remember } : {}) }),
	});
	return {
		status: res.status,
		setCookie: res.headers.get("set-cookie") ?? "",
		body: (await res.json()) as { deviceId: string; deviceToken: string; accessMode: string; error?: string },
	};
}

const DESKTOP_ONLY_SAMPLES: Array<[string, unknown[]]> = [
	[channelOf(SettingsContract, "saveApiKey"), ["openai", "sk-secret"]],
	[channelOf(PackagesContract, "installPackage"), ["evil-pkg"]],
	[channelOf(McpContract, "removeServer"), ["srv"]],
	[channelOf(BotsContract, "approve"), [{ id: "b1" }]],
	[channelOf(ComputeContract, "saveHost"), [{ id: "h1" }]],
	[channelOf(ComputeContract, "openTerminal"), [{ hostId: "h1" }]],
	[channelOf(PermissionsContract, "setMode"), ["s1", "fullAccess"]],
	[channelOf(PermissionsContract, "respondTrust"), ["req1", "allow"]],
	[channelOf(AppContract, "pickPath"), ["file"]],
	[channelOf(AppContract, "openExternal"), ["https://example.com"]],
	[channelOf(MobileLinkContract, "setPrefs"), [{ accessMode: "collaborate" }]],
	[channelOf(SettingsContract, "testProvider"), ["openai", "gpt-5"]],
	[channelOf(DecisionModelContract, "testDecisionModelConnection"), []],
];

const READONLY_BLOCKED_SAMPLES: Array<[string, unknown[]]> = [
	[channelOf(SessionsContract, "prompt"), ["s1", "blocked"]],
	[channelOf(SessionsContract, "ensureProjectTrust"), ["/tmp"]],
	[channelOf(ItemsContract, "answerItem"), ["item-1", "yes"]],
	[channelOf(PermissionsContract, "respondAsk"), ["req-1", { answer: "ok" }]],
	[channelOf(MemoryContract, "create"), ["/proj", { text: "note" }]],
];

describe("Mobile Gateway pairing", () => {
	it("pairs with 6-digit numeric 5-min OTP (accepting spaces/hyphens), sets remember cookie, rotates against replay, expires after 300s, rate-limits >5/min, and stores 0600 sha256 only", async () => {
		const nowRef = { value: 1_700_000_000_000 };
		const { gateway, storePath, baseUrl } = await setupGateway({ nowRef });
		const firstOtp = gateway.getState().pairing.otp;
		expect(firstOtp).toMatch(/^\d{6}$/);

		const spacedOtp = `${firstOtp.slice(0, 3)} ${firstOtp.slice(3, 6)}`;
		const ok = await pairDevice(baseUrl, spacedOtp, "iPhone 15 Pro");
		expect(ok.status).toBe(200);
		expect(ok.body.deviceId).toBeTruthy();
		expect(ok.body.deviceToken.length).toBeGreaterThanOrEqual(32);
		expect(ok.setCookie).toContain("drone_mobile_token=");
		expect(ok.setCookie).toContain("HttpOnly");
		expect(ok.setCookie).toContain("SameSite=Strict");
		expect(ok.setCookie).toContain("Max-Age=31536000");

		const fileStat = await stat(storePath);
		if (process.platform !== "win32") expect(fileStat.mode & 0o777).toBe(0o600);
		const diskRaw = await readFile(storePath, "utf8");
		expect(diskRaw).not.toContain(ok.body.deviceToken);
		expect(diskRaw).toContain(hashDeviceToken(ok.body.deviceToken));

		expect((await pairDevice(baseUrl, firstOtp)).status).toBe(401);
		const rotatedOtp = gateway.getState().pairing.otp;
		expect(rotatedOtp).toMatch(/^\d{6}$/);
		expect(rotatedOtp).not.toBe(firstOtp);

		// Still valid after 65s, expires after 300s
		nowRef.value += 65_000;
		const ephem = await pairDevice(
			baseUrl,
			`${rotatedOtp.slice(0, 3)}-${rotatedOtp.slice(3, 6)}`,
			"Temp Phone",
			"web",
			false,
		);
		expect(ephem.status).toBe(200);
		expect(ephem.setCookie).toContain("Max-Age=0");

		const thirdOtp = gateway.getState().pairing.otp;
		nowRef.value += 301_000;
		expect((await pairDevice(baseUrl, thirdOtp)).status).toBe(401);

		nowRef.value += 65_000;
		for (let i = 0; i < 5; i += 1) expect((await pairDevice(baseUrl, "000000")).status).toBe(401);
		expect((await pairDevice(baseUrl, "000000")).status).toBe(429);
	});
});

describe("Mobile Gateway remembered session", () => {
	it("restores remembered device via HttpOnly cookie on /mobile/session and /mobile/ws, and rejects after revoke", async () => {
		const { gateway, baseUrl, wsUrl } = await setupGateway();
		const paired = await pairDevice(
			baseUrl,
			gateway.getState().pairing.otp,
			"Remembered iPhone",
			"ios-web",
			true,
		);
		expect(paired.status).toBe(200);
		const cookiePair = paired.setCookie.split(";")[0] ?? "";
		expect(cookiePair.startsWith("drone_mobile_token=")).toBe(true);

		const probeRes = await fetch(`${baseUrl}/mobile/session`, { headers: { cookie: cookiePair } });
		expect(probeRes.status).toBe(200);
		expect(await probeRes.json()).toEqual({
			ok: true,
			deviceId: paired.body.deviceId,
			deviceName: "Remembered iPhone",
			accessMode: "collaborate",
		});

		// WS hello without explicit token authenticates using upgrade cookie
		const wsClient = await connectWs(wsUrl, { cookie: cookiePair });
		wsClient.ws.send(JSON.stringify({ type: "hello", token: "", lastSeq: 0 }));
		expect(await wsClient.nextMessage()).toMatchObject({
			type: "welcome",
			deviceId: paired.body.deviceId,
		});

		await gateway.revokeDevice(paired.body.deviceId);
		expect((await wsClient.waitClose()).code).toBe(4001);

		const revokedProbe = await fetch(`${baseUrl}/mobile/session`, { headers: { cookie: cookiePair } });
		expect(revokedProbe.status).toBe(401);
		expect(revokedProbe.headers.get("set-cookie")).toContain("Max-Age=0");
	});
});

describe("Mobile Gateway WebSocket replay & revoke", () => {
	it("forbids WS query token, authenticates via hello, replays missed events by lastSeq, and kicks revoked device with 4001", async () => {
		const { gateway, baseUrl, wsUrl } = await setupGateway();
		const { body } = await pairDevice(baseUrl, gateway.getState().pairing.otp);
		const { deviceId, deviceToken } = body;

		const badWs = await connectWs(`${wsUrl}?token=${encodeURIComponent(deviceToken)}`);
		expect((await badWs.waitClose()).code).toBe(4002);

		const c1 = await connectWs(wsUrl);
		c1.ws.send(JSON.stringify({ type: "hello", token: deviceToken, lastSeq: 0 }));
		expect(await c1.nextMessage()).toMatchObject({ type: "welcome", deviceId });

		gateway.broadcast("sessions:event", { step: 1 });
		expect(await c1.nextMessage()).toMatchObject({ type: "event", seq: 1, payload: { step: 1 } });

		c1.ws.close();
		await c1.waitClose();
		gateway.broadcast("sessions:event", { step: 2 });
		gateway.broadcast("sessions:event", { step: 3 });

		const c2 = await connectWs(wsUrl);
		c2.ws.send(JSON.stringify({ type: "hello", token: deviceToken, lastSeq: 1 }));
		expect(await c2.nextMessage()).toMatchObject({ type: "welcome", currentSeq: 3 });
		expect(await c2.nextMessage()).toMatchObject({ type: "event", seq: 2, payload: { step: 2 } });
		expect(await c2.nextMessage()).toMatchObject({ type: "event", seq: 3, payload: { step: 3 } });

		await gateway.revokeDevice(deviceId);
		expect((await c2.waitClose()).code).toBe(4001);

		const c3 = await connectWs(wsUrl);
		c3.ws.send(JSON.stringify({ type: "hello", token: deviceToken, lastSeq: 3 }));
		expect((await c3.waitClose()).code).toBe(4001);
	});
});

describe("Mobile Gateway policy & file isolation", () => {
	it("blocks all 6 desktop-only categories even in collaborate mode and enforces readonly mode live", async () => {
		const { gateway, baseUrl, wsUrl } = await setupGateway();
		const { body } = await pairDevice(baseUrl, gateway.getState().pairing.otp, "Lab Phone", "web");
		const client = await connectWs(wsUrl);
		client.ws.send(JSON.stringify({ type: "hello", token: body.deviceToken, lastSeq: 0 }));
		await client.nextMessage();

		let id = 1;
		for (const [channel, args] of DESKTOP_ONLY_SAMPLES) {
			const res = await client.invoke(id++, channel, args);
			expect(res.ok).toBe(false);
			expect((res.error as { code: string }).code).toBe("mobile_desktop_only");
		}
		expect((await client.invoke(id++, channelOf(SessionsContract, "prompt"), ["s1", "hello"])).ok).toBe(true);
		const testProviderRes = await client.invoke(id++, channelOf(SettingsContract, "testProvider"), [
			"openai",
			"gpt-5",
		]);
		expect(testProviderRes.ok).toBe(false);
		expect((testProviderRes.error as { code: string }).code).toBe("mobile_desktop_only");
		const testDecisionRes = await client.invoke(
			id++,
			channelOf(DecisionModelContract, "testDecisionModelConnection"),
			[],
		);
		expect(testDecisionRes.ok).toBe(false);
		expect((testDecisionRes.error as { code: string }).code).toBe("mobile_desktop_only");

		await gateway.setPrefs({ accessMode: "readonly" });
		expect(await client.nextMessage()).toEqual({ type: "mode", accessMode: "readonly" });

		for (const [channel, args] of READONLY_BLOCKED_SAMPLES) {
			const res = await client.invoke(id++, channel, args);
			expect(res.ok).toBe(false);
			expect((res.error as { code: string }).code).toBe("mobile_readonly_blocked");
		}
		expect((await client.invoke(id++, channelOf(SessionsContract, "listAllSessions"), [])).ok).toBe(true);
		client.ws.close();
	});

	it("serves /mobile/files with 200 and 206 Range inside trusted roots and hard-denies traversal/symlinks with 403", async () => {
		const { gateway, baseUrl, projectDir, outsideDir } = await setupGateway();
		const { body } = await pairDevice(baseUrl, gateway.getState().pairing.otp, "Reader Phone");
		const auth = { authorization: `Bearer ${body.deviceToken}` };
		const trustedUrl = `${baseUrl}/mobile/files?path=${encodeURIComponent(join(projectDir, "paper.txt"))}`;

		expect((await fetch(trustedUrl)).status).toBe(401);
		const okFull = await fetch(trustedUrl, { headers: auth });
		expect(okFull.status).toBe(200);
		expect(await okFull.text()).toBe("0123456789ABCDEF");

		const okRange = await fetch(trustedUrl, { headers: { ...auth, range: "bytes=0-4" } });
		expect(okRange.status).toBe(206);
		expect(okRange.headers.get("content-range")).toBe("bytes 0-4/16");
		expect(await okRange.text()).toBe("01234");

		const outside = `${baseUrl}/mobile/files?path=${encodeURIComponent(join(outsideDir, "secret.txt"))}`;
		const traversal = `${baseUrl}/mobile/files?path=${encodeURIComponent("../outside/secret.txt")}&cwd=${encodeURIComponent(projectDir)}`;
		const symlinkUrl = `${baseUrl}/mobile/files?path=${encodeURIComponent(join(projectDir, "escape-link.txt"))}`;
		expect((await fetch(outside, { headers: auth })).status).toBe(403);
		expect((await fetch(traversal, { headers: auth })).status).toBe(403);
		expect((await fetch(symlinkUrl, { headers: auth })).status).toBe(403);
	});
});
