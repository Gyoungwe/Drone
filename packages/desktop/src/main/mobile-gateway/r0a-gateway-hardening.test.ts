import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppContract, channelOf, DecisionModelContract, WorkspaceFilesContract } from "@drone/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

vi.mock("electron", () => ({
	ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
	BrowserWindow: { fromWebContents: vi.fn(() => null) },
	protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
	net: { fetch: vi.fn() },
}));

import { assertMobileMethodAllowed, MobileGatewayPolicyError } from "./policy";
import { createMobileGateway } from "./server";

interface WsClient {
	ws: WebSocket;
	nextMessage: () => Promise<Record<string, unknown>>;
	waitClose: () => Promise<{ code: number; reason: string }>;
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
		ws.once("open", () =>
			resolve({
				ws,
				nextMessage: () => {
					const existing = queue.shift();
					return existing ? Promise.resolve(existing) : new Promise((res) => waiters.push(res));
				},
				waitClose: () => (closed ? Promise.resolve(closed) : new Promise((res) => closeWaiters.push(res))),
			}),
		);
		ws.once("error", reject);
	});
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe("R0a Mobile Gateway policy tightening", () => {
	const BLOCKED_CHANNELS = [
		channelOf(AppContract, "bootstrapBioEnv"),
		channelOf(DecisionModelContract, "resolveDecisionOutcome"),
	];

	it("hard-blocks desktop-only channels in collaborate and readonly modes while allowing readonly pending proposal reads", () => {
		for (const mode of ["collaborate", "readonly"] as const) {
			for (const channel of BLOCKED_CHANNELS) {
				let caught: unknown;
				try {
					assertMobileMethodAllowed(channel, [], mode);
				} catch (err) {
					caught = err;
				}
				expect(caught, `expected ${channel} to be blocked in ${mode} mode`).toBeInstanceOf(
					MobileGatewayPolicyError,
				);
				expect((caught as MobileGatewayPolicyError).code).toBe("mobile_desktop_only");
			}
		}
		expect(() =>
			assertMobileMethodAllowed(
				channelOf(DecisionModelContract, "listPendingMemoryProposals"),
				[],
				"readonly",
			),
		).not.toThrow();
	});
});

describe("R0a Mobile Gateway WS Upgrade Origin allowlist (Capacitor Android https://localhost)", () => {
	it("allows https://localhost with token auth while blocking cookie-only auth and non-allowlisted origins", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-mobile-r0a-"));
		const gateway = createMobileGateway({
			storePath: join(root, "mobile-gateway.json"),
			preferredPort: 0,
			getAllowedRoots: async () => [root],
			resolveHandler: () => vi.fn(async () => ({ ok: true })),
		});
		const state = await gateway.start();
		cleanups.push(async () => {
			await gateway.dispose();
			await rm(root, { recursive: true, force: true });
		});

		const pairRes = await fetch(`http://127.0.0.1:${state.port}/mobile/pair`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ otp: state.pairing.otp, deviceName: "Pixel 9", platform: "android" }),
		});
		const paired = (await pairRes.json()) as { deviceToken: string };
		const wsUrl = `ws://127.0.0.1:${state.port}/mobile/ws`;
		const cookie = `drone_mobile_token=${encodeURIComponent(paired.deviceToken)}`;

		// Android Capacitor origin: https://localhost must NOT 403 and authenticates via hello token
		const androidWs = await connectWs(wsUrl, { origin: "https://localhost" });
		androidWs.ws.send(JSON.stringify({ type: "hello", token: paired.deviceToken, lastSeq: 0 }));
		expect(await androidWs.nextMessage()).toMatchObject({ type: "welcome" });
		androidWs.ws.close();
		await androidWs.waitClose();

		// Cookie-only auth from https://localhost remains rejected (not same-origin with gateway port)
		const androidCookieOnly = await connectWs(wsUrl, { origin: "https://localhost", cookie });
		androidCookieOnly.ws.send(JSON.stringify({ type: "hello", token: "", lastSeq: 0 }));
		expect((await androidCookieOnly.waitClose()).code).toBe(4001);

		// Non-allowlisted external origins still get 403
		await expect(connectWs(wsUrl, { origin: "https://evil.example", cookie })).rejects.toThrow(/403/);
		await expect(connectWs(wsUrl, { origin: "https://localhost:8443", cookie })).rejects.toThrow(/403/);
		await expect(connectWs(wsUrl, { origin: "http://localhost:5173", cookie })).rejects.toThrow(/403/);
	});
});

const SAMPLE_DESKTOP_DECISION_SETTINGS = {
	enabled: true,
	engine: "laya-local" as const,
	localModelDir: "/Users/alice/private/custom-laya",
	localLaya: {
		installed: true,
		runtimeReady: true,
		platformSupported: true,
		modelId: "drone-laya-zh-en-v1",
		modelSource: "custom-local" as const,
		modelDir: "/Users/alice/private/custom-laya",
		diskBytes: 123_456,
		state: "ready-idle" as const,
	},
	points: {
		catalogClassify: true,
		turnRouting: true,
		routineScreening: true,
		recallGate: true,
		recallRerank: true,
		memoryWriteGate: true,
	},
	apiKeySet: false,
	corpusCaptureEnabled: false,
};

describe("Mobile Gateway getDecisionModelSettings path redaction", () => {
	it("redacts host absolute paths over mobile gateway while keeping desktop direct response intact", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-mobile-redact-"));
		const channel = channelOf(DecisionModelContract, "getDecisionModelSettings");
		const desktopHandler = vi.fn(async () => SAMPLE_DESKTOP_DECISION_SETTINGS);
		const gateway = createMobileGateway({
			storePath: join(root, "mobile-gateway.json"),
			preferredPort: 0,
			getAllowedRoots: async () => [root],
			resolveHandler: (ch) => (ch === channel ? desktopHandler : undefined),
		});
		const state = await gateway.start();
		cleanups.push(async () => {
			await gateway.dispose();
			await rm(root, { recursive: true, force: true });
		});

		const pairRes = await fetch(`http://127.0.0.1:${state.port}/mobile/pair`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ otp: state.pairing.otp, deviceName: "iPhone", platform: "ios" }),
		});
		const paired = (await pairRes.json()) as { deviceToken: string };
		const client = await connectWs(`ws://127.0.0.1:${state.port}/mobile/ws`);
		client.ws.send(JSON.stringify({ type: "hello", token: paired.deviceToken, lastSeq: 0 }));
		expect(await client.nextMessage()).toMatchObject({ type: "welcome" });

		client.ws.send(JSON.stringify({ type: "invoke", id: 42, channel, args: [] }));
		const mobileRes = await client.nextMessage();
		expect(mobileRes).toMatchObject({ type: "result", id: 42, ok: true });
		const mobileData = mobileRes.data as typeof SAMPLE_DESKTOP_DECISION_SETTINGS;
		expect(mobileData.localModelDir).toBeNull();
		expect(mobileData.localLaya.modelDir).toBeNull();
		expect(mobileData.localLaya).toMatchObject({
			installed: true,
			runtimeReady: true,
			platformSupported: true,
			modelId: "drone-laya-zh-en-v1",
			modelSource: "custom-local",
			diskBytes: 123_456,
			state: "ready-idle",
		});

		const directDesktop = await desktopHandler();
		expect(directDesktop.localModelDir).toBe("/Users/alice/private/custom-laya");
		expect(directDesktop.localLaya.modelDir).toBe("/Users/alice/private/custom-laya");

		client.ws.close();
		await client.waitClose();
	});
});

async function setupWorkspaceBoundaryFixture() {
	const root = await mkdtemp(join(tmpdir(), "drone-mobile-wft-"));
	const trusted = join(root, "proj");
	const sub = join(trusted, "sub");
	const prefixSibling = join(root, "proj-secret");
	const untrusted = join(root, "untrusted");
	await mkdir(sub, { recursive: true });
	await mkdir(prefixSibling, { recursive: true });
	await mkdir(untrusted, { recursive: true });
	await writeFile(join(sub, "ok.txt"), "ok", "utf8");
	await symlink(untrusted, join(trusted, "link-dir-escape"));

	const ch = channelOf(WorkspaceFilesContract, "listWorkspaceDir");
	const handler = vi.fn(async () => ({
		root: trusted,
		dir: trusted,
		entries: [],
		truncated: false,
		totalCount: 0,
	}));
	const gateway = createMobileGateway({
		storePath: join(root, "mobile-gateway.json"),
		preferredPort: 0,
		getAllowedRoots: async () => [trusted],
		resolveHandler: (c) => (c === ch ? handler : undefined),
	});
	const state = await gateway.start();
	cleanups.push(async () => {
		await gateway.dispose();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});
	const pairRes = await fetch(`http://127.0.0.1:${state.port}/mobile/pair`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ otp: state.pairing.otp, deviceName: "Phone", platform: "ios" }),
	});
	const paired = (await pairRes.json()) as { deviceToken: string };
	const client = await connectWs(`ws://127.0.0.1:${state.port}/mobile/ws`);
	client.ws.send(JSON.stringify({ type: "hello", token: paired.deviceToken, lastSeq: 0 }));
	expect(await client.nextMessage()).toMatchObject({ type: "welcome" });
	const invoke = async (id: number, args: unknown[]) => {
		client.ws.send(JSON.stringify({ type: "invoke", id, channel: ch, args }));
		for (;;) {
			const msg = await client.nextMessage();
			if (msg.type === "result" && msg.id === id) return msg;
		}
	};
	return { trusted, prefixSibling, untrusted, gateway, handler, client, invoke };
}

describe("Mobile Gateway listWorkspaceDir path boundary (T908)", () => {
	it("blocks untrusted/prefix/symlink cwd and escaping subPath in both collaborate and readonly modes", async () => {
		const { trusted, prefixSibling, untrusted, gateway, handler, client, invoke } =
			await setupWorkspaceBoundaryFixture();
		const denied: unknown[][] = [
			[{ cwd: untrusted, showHidden: true }],
			[{ cwd: prefixSibling }],
			[{ cwd: join(trusted, "link-dir-escape") }],
			[{ cwd: trusted, subPath: "../untrusted" }],
			[{ cwd: trusted, subPath: "link-dir-escape" }],
			[{ cwd: trusted, subPath: "/etc" }],
			[{ cwd: trusted, subPath: "C:\\Windows" }],
			[{}],
			[{ cwd: "." }],
		];
		for (const mode of ["collaborate", "readonly"] as const) {
			await gateway.setPrefs({ accessMode: mode });
			for (const [idx, args] of denied.entries()) {
				const res = await invoke((mode === "readonly" ? 200 : 100) + idx, args);
				expect(res.ok, `expected denied in ${mode} for ${JSON.stringify(args)}`).toBe(false);
			}
			expect((await invoke(mode === "readonly" ? 290 : 190, [{ cwd: trusted }])).ok).toBe(true);
			expect((await invoke(mode === "readonly" ? 291 : 191, [{ cwd: trusted, subPath: "sub" }])).ok).toBe(
				true,
			);
		}
		expect(handler).toHaveBeenCalledTimes(4);
		client.ws.close();
		await client.waitClose();
	});
});
