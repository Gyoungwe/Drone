import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AppContract,
	ComputeContract,
	channelOf,
	MobileLinkContract,
	PackagesContract,
	PermissionsContract,
	ProjectSpaceContract,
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

import { issueHtmlPreviewUrl, resetHtmlPreviewRoots } from "../html-preview-protocol";
import { isRemoteIpAllowed } from "./network";
import { createMobileGateway } from "./server";
import { createMobileGatewayStore } from "./store";

interface WsClient {
	ws: WebSocket;
	nextMessage: () => Promise<Record<string, unknown>>;
	waitClose: () => Promise<{ code: number; reason: string }>;
	invoke: (id: number, channel: string, args?: unknown[]) => Promise<Record<string, unknown>>;
}

function connectWs(url: string, headers?: Record<string, string>): Promise<WsClient> {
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
		const client: WsClient = {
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
	resetHtmlPreviewRoots();
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setupFixture() {
	const root = await mkdtemp(join(tmpdir(), "drone-mobile-sec-"));
	const trusted = join(root, "proj");
	const dailyDir = join(root, "daily");
	const prefixSibling = join(root, "proj-secret");
	const untrusted = join(root, "untrusted");
	await mkdir(trusted, { recursive: true });
	await mkdir(dailyDir, { recursive: true });
	await mkdir(prefixSibling, { recursive: true });
	await mkdir(untrusted, { recursive: true });
	await writeFile(join(trusted, "report.html"), "<h1>ok</h1>", "utf8");
	await writeFile(join(prefixSibling, "secret.html"), "<h1>prefix-leak</h1>", "utf8");
	await writeFile(join(prefixSibling, "secret.txt"), "PREFIX-SECRET", "utf8");
	await writeFile(join(untrusted, "untrusted.html"), "<h1>untrusted</h1>", "utf8");
	await symlink(join(prefixSibling, "secret.html"), join(trusted, "link-escape.html"));
	await symlink(untrusted, join(trusted, "link-dir-escape"));

	const calls = new Map<string, Mock<RegisteredChannelHandler>>();
	const nowRef = { value: 1_700_000_000_000 };
	const gateway = createMobileGateway({
		storePath: join(root, "mobile-gateway.json"),
		preferredPort: 0,
		getAllowedRoots: async () => [trusted, dailyDir],
		resolveHandler: (channel) => {
			let fn = calls.get(channel);
			if (!fn) {
				fn = vi.fn<RegisteredChannelHandler>(async () => ({ ok: true, channel }));
				calls.set(channel, fn);
			}
			return fn;
		},
		now: () => nowRef.value,
	});
	const state = await gateway.start();
	cleanups.push(async () => {
		await gateway.dispose();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});
	const pairRes = await fetch(`http://127.0.0.1:${state.port}/mobile/pair`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ otp: state.pairing.otp, deviceName: "Audit Phone", platform: "ios" }),
	});
	const paired = (await pairRes.json()) as { deviceId: string; deviceToken: string };
	return {
		root,
		trusted,
		dailyDir,
		prefixSibling,
		untrusted,
		gateway,
		calls,
		nowRef,
		baseUrl: `http://127.0.0.1:${state.port}`,
		wsUrl: `ws://127.0.0.1:${state.port}/mobile/ws`,
		deviceId: paired.deviceId,
		deviceToken: paired.deviceToken,
	};
}

const EXTRA_DESKTOP_ONLY_CASES: Array<[string, unknown[]]> = [
	[channelOf(MobileLinkContract, "getState"), []],
	[channelOf(ProjectSpaceContract, "addProject"), ["/etc"]],
	[channelOf(ProjectSpaceContract, "removeProject"), ["/etc"]],
	[channelOf(ProjectSpaceContract, "importLegacyProjects"), [["/etc"]]],
	[channelOf(SessionsContract, "ensureProjectTrust"), ["/etc"]],
	[channelOf(AppContract, "importDroppedFile"), ["/etc/hosts", "s1"]],
	[channelOf(AppContract, "previewSkillUrl"), ["https://example.com/SKILL.md"]],
	[channelOf(PackagesContract, "previewPluginSource"), [{ kind: "local", path: "/etc" }]],
	[channelOf(ComputeContract, "probeHost"), ["h1"]],
	[channelOf(ComputeContract, "getTerminal"), ["t1"]],
	[channelOf(AppContract, "saveUiState"), [{ desktop: { openAtLogin: true } }]],
	[channelOf(PermissionsContract, "setMode"), ["s1", "fullAccess"]],
];

describe("Mobile Gateway HTML preview & path boundary", () => {
	it("enforces trusted-root realpath on /mobile/html-preview, /mobile/files prefix collisions, and path-taking WS channels", async () => {
		const { trusted, dailyDir, prefixSibling, untrusted, baseUrl, wsUrl, deviceToken, calls } =
			await setupFixture();
		const auth = { authorization: `Bearer ${deviceToken}` };
		const prefixFile = `${baseUrl}/mobile/files?path=${encodeURIComponent(join(prefixSibling, "secret.txt"))}`;
		expect((await fetch(prefixFile, { headers: auth })).status).toBe(403);

		const trustedToken = new URL(await issueHtmlPreviewUrl(join(trusted, "report.html"))).hostname;
		const untrustedToken = new URL(await issueHtmlPreviewUrl(join(untrusted, "untrusted.html"))).hostname;
		const prefixToken = new URL(await issueHtmlPreviewUrl(join(prefixSibling, "secret.html"))).hostname;
		expect((await fetch(`${baseUrl}/mobile/html-preview/${trustedToken}/report.html`)).status).toBe(200);
		expect((await fetch(`${baseUrl}/mobile/html-preview/${untrustedToken}/untrusted.html`)).status).toBe(403);
		expect((await fetch(`${baseUrl}/mobile/html-preview/${prefixToken}/secret.html`)).status).toBe(403);
		expect((await fetch(`${baseUrl}/mobile/html-preview/${trustedToken}/link-escape.html`)).status).toBe(403);
		expect((await fetch(`${baseUrl}/mobile/html-preview/bad@token/report.html`)).status).toBe(400);

		const client = await connectWs(wsUrl);
		client.ws.send(JSON.stringify({ type: "hello", token: deviceToken, lastSeq: 0 }));
		await client.nextMessage();
		const deniedWs: Array<[string, unknown[]]> = [
			[channelOf(AppContract, "htmlPreviewUrl"), [join(untrusted, "untrusted.html")]],
			[channelOf(AppContract, "htmlPreviewUrl"), [join(trusted, "link-escape.html")]],
			[channelOf(AppContract, "getFigureAnnotations"), [join(prefixSibling, "secret.txt")]],
			[channelOf(AppContract, "saveFigureAnnotations"), [join(prefixSibling, "secret.txt"), undefined, []]],
			[channelOf(SessionsContract, "listProjectFiles"), [prefixSibling]],
			[channelOf(SessionsContract, "listSlashCommandsForCwd"), [untrusted]],
			[channelOf(SessionsContract, "createSession"), [{ cwd: untrusted }]],
		];
		for (const [idx, [channel, args]] of deniedWs.entries()) {
			expect((await client.invoke(idx + 1, channel, args)).ok).toBe(false);
		}
		expect(
			(await client.invoke(100, channelOf(AppContract, "htmlPreviewUrl"), [join(trusted, "report.html")])).ok,
		).toBe(true);
		expect((await client.invoke(101, channelOf(SessionsContract, "listProjectFiles"), [trusted])).ok).toBe(
			true,
		);
		expect(
			(await client.invoke(102, channelOf(SessionsContract, "listSlashCommandsForCwd"), [dailyDir])).ok,
		).toBe(true);
		expect(
			(await client.invoke(103, channelOf(SessionsContract, "createSession"), [{ cwd: dailyDir }])).ok,
		).toBe(true);
		expect(await client.invoke(104, channelOf(SessionsContract, "ensureProjectTrust"), [dailyDir])).toEqual({
			type: "result",
			id: 104,
			ok: true,
			data: true,
		});
		expect(await client.invoke(105, channelOf(SessionsContract, "ensureProjectTrust"), [trusted])).toEqual({
			type: "result",
			id: 105,
			ok: true,
			data: true,
		});
		expect(calls.has(channelOf(SessionsContract, "ensureProjectTrust"))).toBe(false);
		client.ws.close();
	});
});

describe("Mobile Gateway session directory bypass hardening", () => {
	it("rejects omitted, empty, non-string, relative, and symlink-escaping cwd args", async () => {
		const { trusted, wsUrl, deviceToken } = await setupFixture();
		const client = await connectWs(wsUrl);
		client.ws.send(JSON.stringify({ type: "hello", token: deviceToken, lastSeq: 0 }));
		await client.nextMessage();

		const linkDirEscape = join(trusted, "link-dir-escape");
		const denied: Array<[string, unknown[]]> = [
			[channelOf(SessionsContract, "listProjectFiles"), []],
			[channelOf(SessionsContract, "listProjectFiles"), [""]],
			[channelOf(SessionsContract, "listProjectFiles"), ["."]],
			[channelOf(SessionsContract, "listSlashCommandsForCwd"), []],
			[channelOf(SessionsContract, "listSlashCommandsForCwd"), ["."]],
			[channelOf(SessionsContract, "createSession"), []],
			[channelOf(SessionsContract, "createSession"), [{}]],
			[channelOf(SessionsContract, "createSession"), [{ cwd: "" }]],
			[channelOf(SessionsContract, "createSession"), [{ cwd: 123 }]],
			[channelOf(SessionsContract, "createSession"), [{ cwd: "." }]],
			[channelOf(SessionsContract, "createSession"), [{ cwd: linkDirEscape }]],
		];
		for (const [idx, [channel, args]] of denied.entries()) {
			expect((await client.invoke(idx + 1, channel, args)).ok).toBe(false);
		}
		for (const [idx, badCwd] of ["", ".", linkDirEscape].entries()) {
			const res = await client.invoke(50 + idx, channelOf(SessionsContract, "ensureProjectTrust"), [badCwd]);
			expect(res.ok).toBe(false);
			expect((res.error as { code: string }).code).toBe("mobile_desktop_only");
		}
		client.ws.close();
	});
});

describe("Mobile Gateway privilege & broadcast isolation", () => {
	it("blocks OTP/trust/project-roster/drop-import escalations and suppresses sensitive desktop broadcasts", async () => {
		const { gateway, wsUrl, deviceToken } = await setupFixture();
		const client = await connectWs(wsUrl);
		client.ws.send(JSON.stringify({ type: "hello", token: deviceToken, lastSeq: 0 }));
		await client.nextMessage();

		let id = 1;
		for (const [channel, args] of EXTRA_DESKTOP_ONLY_CASES) {
			const res = await client.invoke(id++, channel, args);
			expect(res.ok).toBe(false);
			expect((res.error as { code: string }).code).toBe("mobile_desktop_only");
		}
		expect((await client.invoke(id++, channelOf(AppContract, "saveUiState"), [{ theme: "dark" }])).ok).toBe(
			true,
		);

		gateway.broadcast(channelOf(MobileLinkContract, "changed"), { pairing: { otp: "999999" } });
		gateway.broadcast(channelOf(SettingsContract, "loginEvent"), { token: "secret-oauth" });
		gateway.broadcast(channelOf(PermissionsContract, "trustRequest"), { cwd: "/untrusted" });
		gateway.broadcast(channelOf(ComputeContract, "terminalOutput"), { chunk: "root@hpc" });
		gateway.broadcast(channelOf(SessionsContract, "event"), { safe: true });
		expect(await client.nextMessage()).toMatchObject({
			type: "event",
			seq: 1,
			channel: channelOf(SessionsContract, "event"),
			payload: { safe: true },
		});
		client.ws.close();
	});
});

describe("Mobile Gateway auth, rate-limit & store concurrency", () => {
	it("ignores X-Forwarded-For spoofing, rejects query credential variants, checks channel IP rules, and serializes store writes", async () => {
		const { baseUrl, wsUrl, deviceToken, root, nowRef } = await setupFixture();
		nowRef.value += 65_000;
		for (let i = 0; i < 5; i += 1) {
			const res = await fetch(`${baseUrl}/mobile/pair`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-forwarded-for": `203.0.113.${i + 1}` },
				body: JSON.stringify({ otp: "000000" }),
			});
			expect(res.status).toBe(401);
		}
		const limited = await fetch(`${baseUrl}/mobile/pair`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.99" },
			body: JSON.stringify({ otp: "000000" }),
		});
		expect(limited.status).toBe(429);

		for (const qs of ["TOKEN=abc", `deviceToken=${deviceToken}`, "auth=xyz"]) {
			expect((await (await connectWs(`${wsUrl}?${qs}`)).waitClose()).code).toBe(4002);
		}

		expect(
			isRemoteIpAllowed("::ffff:127.0.0.1", { lan: false, tailscale: false, cloudflareTunnel: false }),
		).toBe(true);
		expect(
			isRemoteIpAllowed("::ffff:192.168.1.42", { lan: false, tailscale: true, cloudflareTunnel: false }),
		).toBe(false);
		expect(
			isRemoteIpAllowed("::ffff:10.126.126.8", { lan: true, tailscale: false, cloudflareTunnel: false }),
		).toBe(false);
		expect(
			isRemoteIpAllowed("::ffff:100.64.1.2", { lan: false, tailscale: true, cloudflareTunnel: false }),
		).toBe(true);

		const storePath = join(root, "serialized.json");
		const store = createMobileGatewayStore(storePath);
		await store.load();
		const { device } = await store.registerDevice({ name: "Race Phone", platform: "ios" });
		await Promise.all([store.touchDevice(device.id, 123), store.revokeDevice(device.id)]);
		const persisted = JSON.parse(await readFile(storePath, "utf8")) as { devices: unknown[] };
		expect(persisted.devices).toEqual([]);
	});
});

describe("Mobile Gateway Origin & Cookie CSWSH defense", () => {
	it("blocks CSWSH cross-origin/cross-port WS upgrades and cookie auth from Capacitor origins", async () => {
		const { baseUrl, wsUrl, deviceToken } = await setupFixture();
		const cookie = `drone_mobile_token=${encodeURIComponent(deviceToken)}`;

		const okWs = await connectWs(wsUrl, { origin: baseUrl, cookie });
		okWs.ws.send(JSON.stringify({ type: "hello", token: "", lastSeq: 0 }));
		expect(await okWs.nextMessage()).toMatchObject({ type: "welcome" });
		okWs.ws.close();
		await okWs.waitClose();

		await expect(connectWs(wsUrl, { origin: "https://evil.example", cookie })).rejects.toThrow(/403/);
		await expect(connectWs(wsUrl, { origin: "http://127.0.0.1:9999", cookie })).rejects.toThrow(/403/);
		await expect(connectWs(wsUrl, { origin: "null", cookie })).rejects.toThrow(/403/);

		const capNoToken = await connectWs(wsUrl, { origin: "capacitor://localhost", cookie });
		capNoToken.ws.send(JSON.stringify({ type: "hello", token: "", lastSeq: 0 }));
		expect((await capNoToken.waitClose()).code).toBe(4001);

		const capWithToken = await connectWs(wsUrl, { origin: "capacitor://localhost" });
		capWithToken.ws.send(JSON.stringify({ type: "hello", token: deviceToken, lastSeq: 0 }));
		expect(await capWithToken.nextMessage()).toMatchObject({ type: "welcome" });
		capWithToken.ws.close();
		await capWithToken.waitClose();
	});

	it("blocks cross-port/same-site cookie auth on /mobile/session and /mobile/files without wiping valid cookies", async () => {
		const { baseUrl, trusted, deviceToken } = await setupFixture();
		const cookie = `drone_mobile_token=${encodeURIComponent(deviceToken)}`;

		const crossPortSession = await fetch(`${baseUrl}/mobile/session`, {
			headers: { origin: "http://127.0.0.1:9999", cookie },
		});
		expect(crossPortSession.status).toBe(401);
		expect(crossPortSession.headers.get("set-cookie")).toBeNull();

		const sameSiteSession = await fetch(`${baseUrl}/mobile/session`, {
			headers: { "sec-fetch-site": "same-site", cookie },
		});
		expect(sameSiteSession.status).toBe(401);

		const crossPortFile = await fetch(
			`${baseUrl}/mobile/files?path=${encodeURIComponent(join(trusted, "report.html"))}`,
			{ headers: { origin: "http://127.0.0.1:9999", cookie } },
		);
		expect(crossPortFile.status).toBe(401);

		const badBearer = await fetch(`${baseUrl}/mobile/session`, {
			headers: { authorization: "Bearer wrong-token", cookie },
		});
		expect(badBearer.status).toBe(401);
		expect(badBearer.headers.get("set-cookie")).toBeNull();
	});
});
