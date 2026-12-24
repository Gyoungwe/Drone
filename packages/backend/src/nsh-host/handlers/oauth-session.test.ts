import { createServer, type RequestListener, type Server } from "node:http";
import type { LoginEventPayload } from "@drone/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { DroneEvent, NshHostContext, ProviderAuthInfo } from "../types";
import { modelHandlers } from "./models";
import {
	createOAuthSessionManager,
	parseLoopbackRedirectTarget,
	validateLoopbackCallbackUrl,
} from "./oauth-session";

const servers: Server[] = [];

afterEach(async () => {
	while (servers.length > 0) {
		const srv = servers.pop();
		if (srv) await new Promise<void>((resolve) => srv.close(() => resolve()));
	}
});

async function startLocalServer(handler: RequestListener): Promise<{ port: number; server: Server }> {
	const server = createServer(handler);
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
	return { port: addr.port, server };
}

function makeProvider(provider = "antigravity"): ProviderAuthInfo {
	return { provider, label: "Google Antigravity", authKind: "oauth", connected: false };
}

function makeLoginHarness(
	startLogin: (
		loginId: string,
		providerId: string,
		emit: (payload: LoginEventPayload) => void,
		options?: { manualCallback?: boolean },
	) => Promise<{ ok: boolean; cancelled?: boolean; error?: string }>,
	hooks?: { respond?: ReturnType<typeof vi.fn>; cancel?: ReturnType<typeof vi.fn> },
) {
	const events: DroneEvent[] = [];
	let onEvent: ((payload: LoginEventPayload) => void) | null = null;
	const emit = (payload: LoginEventPayload) => onEvent?.(payload);
	const respond = hooks?.respond ?? vi.fn();
	const cancel = hooks?.cancel ?? vi.fn();
	const startSpy = vi.fn((loginId: string, providerId: string, options?: { manualCallback?: boolean }) =>
		startLogin(loginId, providerId, emit, options),
	);
	const backend: NshHostContext["backend"] = {
		settings: {
			listProviders: async () => [
				{ id: "antigravity", name: "Google Antigravity", oauth: true, configured: false, models: [] },
			],
		} as unknown as NonNullable<NshHostContext["backend"]["settings"]>,
		sessions: {
			onLoginEvent: (cb: (payload: LoginEventPayload) => void) => {
				onEvent = cb;
				return () => {
					onEvent = null;
				};
			},
		} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		login: { startLogin: startSpy, respond, cancel } as unknown as NonNullable<
			NshHostContext["backend"]["login"]
		>,
	};
	return { events, backend, startSpy, respond, cancel };
}

it("forwards inline auth events and answers via Channel A without nativePrompt dialogs", async () => {
	const openBrowser = vi.fn(async () => {
		throw new Error("browser unavailable");
	});
	let finishLogin: (() => void) | null = null;
	const respond = vi.fn(() => finishLogin?.());
	const { events, backend, startSpy } = makeLoginHarness(
		async (loginId, _p, emit) => {
			emit({
				loginId,
				kind: "event",
				event: {
					type: "auth_url",
					url: "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st1",
				},
			});
			emit({ loginId, kind: "event", event: { type: "progress", message: "等待授权" } });
			emit({
				loginId,
				kind: "event",
				event: { type: "device_code", verificationUri: "https://example.com/device", userCode: "ABCD-1234" },
			});
			emit({
				loginId,
				kind: "prompt",
				promptId: `${loginId}:1`,
				prompt: { type: "manual_code", message: "请粘贴授权码", placeholder: "4/0A..." },
			});
			await new Promise<void>((resolve) => {
				finishLogin = resolve;
			});
			return { ok: true };
		},
		{ respond },
	);

	const mgr = createOAuthSessionManager({ emitEvent: (ev) => events.push(ev), backend }, { openBrowser });
	const loginPromise = mgr.authorize(makeProvider(), { manualCallback: true });
	await new Promise((r) => setTimeout(r, 15));

	expect(startSpy).toHaveBeenCalledWith(expect.any(String), "antigravity", { manualCallback: true });
	expect(openBrowser).toHaveBeenCalledTimes(2);
	expect(events.some((e) => e.type === "auth_url" && e.mode === "manual" && e.manualCallbackSupported)).toBe(
		true,
	);
	expect(events.some((e) => e.type === "auth_device_code" && e.userCode === "ABCD-1234")).toBe(true);
	expect(events.some((e) => e.type === "auth_progress" && e.message === "等待授权")).toBe(true);
	expect(events.find((e) => e.type === "auth_prompt")).toMatchObject({
		type: "auth_prompt",
		inputKind: "text",
		placeholder: "4/0A...",
	});
	await expect(mgr.respondAuthPrompt({ provider: "antigravity", value: "   " })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(mgr.respondAuthPrompt({ provider: "antigravity", value: "abc\ndef" })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	expect(await mgr.respondAuthPrompt({ provider: "antigravity", value: "  4/0A-inline-code  " })).toEqual({
		ok: true,
		via: "prompt",
	});
	await loginPromise;
	expect(respond).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(":1"), "4/0A-inline-code");
});

it("skips browser launch when openBrowser is false or nativeBrowser instruction is set", async () => {
	const openBrowser = vi.fn(async () => undefined);
	const { backend } = makeLoginHarness(async (loginId, _p, emit) => {
		emit({
			loginId,
			kind: "event",
			event: {
				type: "auth_url",
				url: "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A43210%2Fcb&state=s1",
				instructions: "如果浏览器未自动打开，请点击此链接完成登录",
			},
		});
		return { ok: true };
	});
	const mgr = createOAuthSessionManager({ emitEvent: () => undefined, backend }, { openBrowser });
	await mgr.authorize(makeProvider());
	await mgr.authorize(makeProvider("openai-codex"), { openBrowser: false });
	expect(openBrowser).not.toHaveBeenCalled();
});

it("relays strictly pinned loopback callback to 127.0.0.1 and never follows 3xx redirects", async () => {
	let trapHits = 0;
	const trap = await startLocalServer((_req, res) => {
		trapHits += 1;
		res.writeHead(200);
		res.end("trap");
	});
	let receivedPath = "";
	let finishLogin: (() => void) | null = null;
	const cbServer = await startLocalServer((req, res) => {
		receivedPath = req.url ?? "";
		res.writeHead(302, { Location: `http://127.0.0.1:${trap.port}/pwn` });
		res.end("redirecting");
		finishLogin?.();
	});
	const { events, backend } = makeLoginHarness(async (loginId, _p, emit) => {
		emit({
			loginId,
			kind: "event",
			event: {
				type: "auth_url",
				url: `https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=${encodeURIComponent(`http://localhost:${cbServer.port}/oauth-callback`)}&state=secret-state-42`,
			},
		});
		await new Promise<void>((resolve) => {
			finishLogin = resolve;
		});
		return { ok: true };
	});

	const mgr = createOAuthSessionManager({ emitEvent: (ev) => events.push(ev), backend });
	const loginPromise = mgr.authorize(makeProvider(), { openBrowser: false });
	await new Promise((r) => setTimeout(r, 15));

	expect(events).toContainEqual(
		expect.objectContaining({ type: "auth_url", mode: "loopback", manualCallbackSupported: true }),
	);
	const res = await mgr.respondAuthPrompt({
		provider: "antigravity",
		value: `http://localhost:${cbServer.port}/oauth-callback?code=4/0A-good&state=secret-state-42`,
	});
	expect(res).toEqual({ ok: true, via: "loopback" });
	await loginPromise;
	expect(receivedPath).toBe("/oauth-callback?code=4/0A-good&state=secret-state-42");
	expect(trapHits).toBe(0);
});

it("blocks SSRF, cross-port, cross-path, traversal, non-loopback, state mismatch, and missing code", () => {
	const target = parseLoopbackRedirectTarget(
		"https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A45678%2Foauth-callback&state=expected-state",
	);
	expect(target).toEqual({ host: "localhost", port: 45678, pathname: "/oauth-callback" });
	if (!target) throw new Error("Expected loopback target");
	expect(
		validateLoopbackCallbackUrl(
			"http://127.0.0.1:45678/oauth-callback?code=ok&state=expected-state",
			target,
			"expected-state",
		),
	).toEqual({ search: "?code=ok&state=expected-state" });

	for (const bad of [
		"https://localhost:45678/oauth-callback?code=1&state=expected-state",
		"http://user:pass@localhost:45678/oauth-callback?code=1&state=expected-state",
		"http://evil.example:45678/oauth-callback?code=1&state=expected-state",
		"http://169.254.169.254:45678/oauth-callback?code=1",
		"http://127.1:45678/oauth-callback?code=1",
		"http://[::1]:45678/oauth-callback?code=1",
		"http://localhost.evil.example:45678/oauth-callback?code=1",
		"http://localhost:45679/oauth-callback?code=1&state=expected-state",
		"http://localhost:45678/other?code=1&state=expected-state",
		"http://localhost:45678/oauth-callback/../admin?code=1&state=expected-state",
		"http://localhost:45678/oauth-callback%2fadmin?code=1&state=expected-state",
		"http://localhost:45678/oauth-callback%5cadmin?code=1&state=expected-state",
		"http://localhost:45678/oauth-callback?state=expected-state",
		"http://localhost:45678/oauth-callback?code=1&state=wrong-state",
		`http://localhost:45678/oauth-callback?code=${"a".repeat(4_100)}`,
		"http://localhost:45678/oauth-callback?code=1\r\nX-Inject: 1",
	]) {
		expect(() => validateLoopbackCallbackUrl(bad, target, "expected-state")).toThrow();
	}
});

it("cancels active login and clears pending prompts via settings.cancelAuthorize", async () => {
	let rejectLogin: ((res: { ok: false; cancelled: true; error: string }) => void) | null = null;
	const cancel = vi.fn(() => {
		rejectLogin?.({ ok: false, cancelled: true, error: "Login cancelled" });
	});
	const { events, backend } = makeLoginHarness(
		async (loginId, _p, emit) => {
			emit({
				loginId,
				kind: "prompt",
				promptId: `${loginId}:1`,
				prompt: { type: "manual_code", message: "Paste code" },
			});
			return new Promise((resolve) => {
				rejectLogin = resolve;
			});
		},
		{ cancel },
	);

	const handlers = modelHandlers({
		backend,
		agentDir: "/tmp/agent",
		defaultCwd: "/tmp",
		workspaceRoots: new Set(["/tmp"]),
		emitEvent: (ev) => events.push(ev),
	});
	const authPromise = handlers["settings.authorizeProvider"]("antigravity", "oauth", {
		manualCallback: true,
		openBrowser: false,
	});
	await new Promise((r) => setTimeout(r, 15));

	expect(await handlers["settings.cancelAuthorize"]("antigravity")).toEqual({ ok: true, cancelled: true });
	await expect(authPromise).rejects.toThrow(/Login cancelled/);
	expect(cancel).toHaveBeenCalledTimes(1);
	expect(events.some((e) => e.type === "auth_prompt_cleared")).toBe(true);
	expect(await handlers["settings.cancelAuthorize"]("antigravity")).toEqual({ ok: true, cancelled: false });
});

it("blocks cross-provider mismatch, stale promptId fallthrough, and concurrent duplicate loopback relays", async () => {
	let capturedLoginId = "";
	const hooks: { finishLogin?: () => void; releaseServer?: () => void } = {};
	let relayHits = 0;
	const cbServer = await startLocalServer((_req, res) => {
		relayHits += 1;
		hooks.releaseServer = () => {
			res.writeHead(200);
			res.end("ok");
		};
	});
	const { backend } = makeLoginHarness(async (loginId, _p, emit) => {
		capturedLoginId = loginId;
		emit({
			loginId,
			kind: "event",
			event: {
				type: "auth_url",
				url: `https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=${encodeURIComponent(`http://localhost:${cbServer.port}/cb`)}&state=st-ok`,
			},
		});
		await new Promise<void>((resolve) => {
			hooks.finishLogin = resolve;
		});
		return { ok: true };
	});
	const mgr = createOAuthSessionManager({ emitEvent: () => undefined, backend });
	const loginPromise = mgr.authorize(makeProvider("antigravity"), { openBrowser: false });
	await new Promise((r) => setTimeout(r, 15));

	// Cross-provider mismatch with valid loginId must fail
	await expect(
		mgr.respondAuthPrompt({
			loginId: capturedLoginId,
			provider: "openai-codex",
			value: `http://localhost:${cbServer.port}/cb?code=1&state=st-ok`,
		}),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	// Explicit stale promptId must never fall through to Channel B loopback relay
	await expect(
		mgr.respondAuthPrompt({
			loginId: capturedLoginId,
			promptId: `${capturedLoginId}:stale`,
			value: `http://localhost:${cbServer.port}/cb?code=1&state=st-ok`,
		}),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	await expect(
		mgr.respondAuthPrompt("stale-prompt-only", `http://localhost:${cbServer.port}/cb?code=1&state=st-ok`),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	expect(relayHits).toBe(0);

	// Concurrent duplicate relay calls: second rejected while first is in-flight
	const url = `http://localhost:${cbServer.port}/cb?code=once&state=st-ok`;
	const first = mgr.respondAuthPrompt({ loginId: capturedLoginId, value: url });
	await new Promise((r) => setTimeout(r, 15));
	await expect(mgr.respondAuthPrompt({ loginId: capturedLoginId, value: url })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	hooks.releaseServer?.();
	expect(await first).toEqual({ ok: true, via: "loopback" });
	expect(relayHits).toBe(1);
	hooks.finishLogin?.();
	await loginPromise;
});

it("redacts secrets from OAuth errors and ignores unsafe auth_url events fail-closed", async () => {
	const openBrowser = vi.fn(async () => undefined);
	const { events, backend } = makeLoginHarness(async (loginId, _p, emit) => {
		emit({ loginId, kind: "event", event: { type: "auth_url", url: "javascript:alert(1)" } });
		return {
			ok: false,
			error:
				"exchange failed: code=4/0A_SECRET_CODE access_token=ya29.SECRET_TOKEN http://localhost:1234/cb?code=4/0A_URL_SECRET",
		};
	});
	const mgr = createOAuthSessionManager({ emitEvent: (ev) => events.push(ev), backend }, { openBrowser });
	let caught: unknown;
	try {
		await mgr.authorize(makeProvider());
	} catch (err) {
		caught = err;
	}
	expect(caught).toMatchObject({ code: "AUTH_FAILED" });
	const msg = (caught as Error).message;
	expect(msg).not.toContain("4/0A_SECRET_CODE");
	expect(msg).not.toContain("SECRET_TOKEN");
	expect(msg).not.toContain("4/0A_URL_SECRET");
	expect(events.some((e) => e.type === "auth_url")).toBe(false);
	expect(openBrowser).not.toHaveBeenCalled();
});
