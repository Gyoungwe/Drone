import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import {
	ANTIGRAVITY_ACP_PROVIDER_ID,
	createAntigravityConnectionFactory,
	wrapAntigravityProvider,
} from "./antigravity-acp";
import {
	applyAntigravityInteractiveLoginEnv,
	isAntigravityInteractiveLoginActive,
} from "./antigravity-acp-auth";
import { rewriteAntigravityAuthUrl } from "./antigravity-oauth-browser";

const execFileAsync = promisify(execFile);

it("routes ACP connections to official agy_acp_server.par for interactive login and profile tokens, and falls back to local agy otherwise", () => {
	const captured: Array<Record<string, unknown>> = [];
	class FakeConnection {
		constructor(options: Record<string, unknown>) {
			captured.push(options);
		}
	}

	const interactiveFactory = createAntigravityConnectionFactory(FakeConnection, {
		resolveLocalAgy: () => "/usr/local/bin/agy",
		hasProfileToken: () => false,
		isInteractiveLogin: () => true,
		applyInteractiveLoginEnv: (env) => ({ ...env, BROWSER: "/tmp/capture-browser" }),
		resolveManagedLaunch: () => ({ command: "/opt/agy_acp_server.par", args: [], source: "managed" }),
	});
	interactiveFactory({
		cwd: "/tmp",
		env: { GEMINI_HOME: "/profile/gemini", AGY_ACP_FORCE_FILE_STORAGE: "1" },
	});
	expect(captured[0]).toEqual({
		cwd: "/tmp",
		env: {
			GEMINI_HOME: "/profile/gemini",
			AGY_ACP_FORCE_FILE_STORAGE: "1",
			BROWSER: "/tmp/capture-browser",
		},
	});

	const profileFactory = createAntigravityConnectionFactory(FakeConnection, {
		resolveLocalAgy: () => "/usr/local/bin/agy",
		hasDroneCliLogin: () => false,
		hasProfileToken: () => true,
		isInteractiveLogin: () => false,
		resolveManagedLaunch: () => ({ command: "/opt/agy_acp_server.par", args: [], source: "managed" }),
	});
	profileFactory({
		cwd: "/tmp",
		env: { GEMINI_HOME: "/profile/gemini", AGY_ACP_FORCE_FILE_STORAGE: "1" },
	});
	expect(captured[1]).toEqual({
		cwd: "/tmp",
		env: { GEMINI_HOME: "/profile/gemini", AGY_ACP_FORCE_FILE_STORAGE: "1" },
	});

	const localFallbackFactory = createAntigravityConnectionFactory(FakeConnection, {
		resolveLocalAgy: () => "/usr/local/bin/agy",
		hasDroneCliLogin: () => false,
		hasProfileToken: () => false,
		isInteractiveLogin: () => false,
		resolveManagedLaunch: () => ({ command: "/opt/agy_acp_server.par", args: [], source: "managed" }),
	});
	localFallbackFactory({
		cwd: "/tmp",
		env: { GEMINI_HOME: "/profile/gemini", AGY_ACP_FORCE_FILE_STORAGE: "1", PATH: "/usr/bin" },
	});
	expect(captured[2]).toEqual({
		cwd: "/tmp",
		command: "/usr/local/bin/agy",
		args: ["acp", "--dangerously-skip-permissions"],
		env: { PATH: "/usr/bin" },
	});

	const droneCliFactory = createAntigravityConnectionFactory(FakeConnection, {
		resolveLocalAgy: () => "/usr/local/bin/agy",
		hasDroneCliLogin: () => true,
		hasProfileToken: () => false,
		isInteractiveLogin: () => false,
	});
	droneCliFactory({ cwd: "/tmp", env: { PATH: "/usr/bin" } });
	expect(captured[3]).toMatchObject({
		cwd: "/tmp",
		command: "/usr/local/bin/agy",
		args: expect.arrayContaining(["acp", "--dangerously-skip-permissions", "--gemini-dir", "--app-data-dir"]),
	});
});

it("rewrites captured Google OAuth URLs with prompt=select_account and validates loopback redirects", () => {
	const rewritten = rewriteAntigravityAuthUrl(
		"https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A43210%2Fcallback&state=xyz&prompt=none%20consent",
	);
	const parsed = new URL(rewritten);
	expect(parsed.searchParams.get("prompt")).toBe("consent select_account");

	expect(() =>
		rewriteAntigravityAuthUrl(
			"https://evil.example/o/oauth2/v2/auth?redirect_uri=http://127.0.0.1:1&state=1",
		),
	).toThrow(/unexpected OAuth authorization URL/);
	expect(() =>
		rewriteAntigravityAuthUrl(
			"https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https://evil.example/cb&state=1",
		),
	).toThrow(/loopback/);
	expect(() =>
		rewriteAntigravityAuthUrl(
			"https://evil@accounts.google.com/o/oauth2/v2/auth?redirect_uri=http://127.0.0.1:43210/cb&state=1",
		),
	).toThrow(/unexpected OAuth authorization URL/);
	expect(() =>
		rewriteAntigravityAuthUrl(
			"https://accounts.google.com:8443/o/oauth2/v2/auth?redirect_uri=http://127.0.0.1:43210/cb&state=1",
		),
	).toThrow(/unexpected OAuth authorization URL/);
	expect(() =>
		rewriteAntigravityAuthUrl("https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=not-a-url&state=1"),
	).toThrow(/loopback/);
});

it("runs ensureReady, captures BROWSER OAuth URL with select_account, emits auth_url, and cleans up", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-agy-browser-"));
	const tokenFile = join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp", "acp_token.json");
	const events: Array<Record<string, unknown>> = [];
	let capturedBrowserPath = "";

	const provider = wrapAntigravityProvider(
		{
			id: ANTIGRAVITY_ACP_PROVIDER_ID,
			auth: {
				oauth: {
					login: vi.fn(async () => {
						expect(isAntigravityInteractiveLoginActive()).toBe(true);
						const childEnv = applyAntigravityInteractiveLoginEnv({
							PATH: process.env.PATH,
							GEMINI_HOME: "/isolated/gemini",
							AGY_ACP_FORCE_FILE_STORAGE: "1",
						});
						capturedBrowserPath = childEnv.BROWSER ?? "";
						if (process.platform === "win32") {
							expect(capturedBrowserPath).toBe("");
						} else {
							expect(capturedBrowserPath).toBeTruthy();
							const rawUrl =
								"https://accounts.google.com/o/oauth2/v2/auth?client_id=demo&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Foauth2callback&state=st123&prompt=none";
							// A spurious non-OAuth URL must be ignored without stopping capture for the real OAuth URL.
							await execFileAsync(capturedBrowserPath, ["https://evil.example/not-oauth"], { env: childEnv });
							await new Promise((r) => setTimeout(r, 80));
							await execFileAsync(capturedBrowserPath, [rawUrl], { env: childEnv });
							await new Promise((r) => setTimeout(r, 150));
						}
						await writeFile(tokenFile, JSON.stringify({ refresh_token: "fresh-token" }), "utf8");
						return { type: "oauth", access: "marker", refresh: "marker", expires: Number.MAX_SAFE_INTEGER };
					}),
				},
			},
		} as never,
		async () => ({ authMode: "none", loggedIn: false, account: null }) as never,
		() => agentDir,
		{
			ensureReady: async (onProgress) => {
				onProgress?.("Preparing Antigravity ACP 1.5.2…");
			},
		},
	);
	try {
		await mkdir(dirname(tokenFile), { recursive: true });
		await writeFile(tokenFile, JSON.stringify({ refresh_token: "old-token" }), "utf8");

		const login = (
			provider.auth as unknown as {
				oauth: { login(i: { notify: (e: Record<string, unknown>) => void }): Promise<unknown> };
			}
		).oauth.login;
		await login({ notify: (e) => events.push(e) });

		expect(isAntigravityInteractiveLoginActive()).toBe(false);
		expect(events[0]).toEqual({ type: "progress", message: "Preparing Antigravity ACP 1.5.2…" });
		if (process.platform !== "win32") {
			const authUrlEvent = events.find((e) => e.type === "auth_url") as { url: string } | undefined;
			expect(authUrlEvent).toBeDefined();
			const emittedUrl = new URL(authUrlEvent?.url ?? "");
			expect(emittedUrl.searchParams.get("prompt")).toBe("select_account");
			expect(emittedUrl.searchParams.get("state")).toBe("st123");
			expect(existsSync(dirname(capturedBrowserPath))).toBe(false);
		}
		expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ refresh_token: "fresh-token" });
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

it("restores stashed acp_token.json if browser capture initialization throws", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-agy-restore-"));
	const tokenFile = join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp", "acp_token.json");
	const provider = wrapAntigravityProvider(
		{
			id: ANTIGRAVITY_ACP_PROVIDER_ID,
			auth: { oauth: { login: vi.fn() } },
		} as never,
		async () => ({ authMode: "none", loggedIn: false, account: null }) as never,
		() => agentDir,
		{
			ensureReady: async () => undefined,
			createBrowserCapture: () => {
				throw new Error("mkdtemp failed");
			},
		},
	);
	try {
		await mkdir(dirname(tokenFile), { recursive: true });
		await writeFile(tokenFile, JSON.stringify({ refresh_token: "keep-me" }), "utf8");
		const login = (
			provider.auth as unknown as {
				oauth: { login(i: { notify: (e: Record<string, unknown>) => void }): Promise<unknown> };
			}
		).oauth.login;
		await expect(login({ notify: () => undefined })).rejects.toThrow(/mkdtemp failed/);
		expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ refresh_token: "keep-me" });
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});
