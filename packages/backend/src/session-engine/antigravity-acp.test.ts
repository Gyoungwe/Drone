import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	createEventBus,
	DefaultResourceLoader,
	getAgentDir,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { LoginService } from "../settings/login";
import { SettingsService } from "../settings/settings";
import {
	ANTIGRAVITY_ACP_PROVIDER_ID,
	clearAntigravityAcpCredentialsForProvider,
	createAntigravityAcpExtensionFactory,
	LEGACY_LOCAL_AGY_LOGIN_MARKER,
	LOCAL_AGY_LOGIN_MARKER,
	resolveAntigravityAcpExtensionPath,
	wrapAntigravityProvider,
} from "./antigravity-acp";
import { createPiJiti, preferUnpackedAsarPath, resolveAntigravityPackageDir } from "./antigravity-local";
import { SessionEngine } from "./engine";

it("resolves the official pi-antigravity-acp-provider extension entry on disk", () => {
	const entryPath = resolveAntigravityAcpExtensionPath();
	expect(entryPath).toMatch(/pi-antigravity-acp-provider[/\\]extensions[/\\]index\.ts$/);
	expect(existsSync(entryPath)).toBe(true);
});

it("rewrites app.asar paths to app.asar.unpacked when the unpacked target exists on disk", () => {
	const posixAsar =
		"/Applications/Drone.app/Contents/Resources/app.asar/node_modules/pi-antigravity-acp-provider/src/acp/connection.ts";
	const posixUnpacked =
		"/Applications/Drone.app/Contents/Resources/app.asar.unpacked/node_modules/pi-antigravity-acp-provider/src/acp/connection.ts";
	expect(preferUnpackedAsarPath(posixAsar, (p) => p === posixUnpacked)).toBe(posixUnpacked);
	expect(preferUnpackedAsarPath(posixAsar, () => false)).toBe(posixAsar);

	const winAsar =
		"C:\\Drone\\resources\\app.asar\\node_modules\\pi-antigravity-acp-provider\\src\\acp\\connection.ts";
	const winUnpacked =
		"C:\\Drone\\resources\\app.asar.unpacked\\node_modules\\pi-antigravity-acp-provider\\src\\acp\\connection.ts";
	expect(preferUnpackedAsarPath(winAsar, (p) => p === winUnpacked)).toBe(winUnpacked);
});

it("exposes antigravity-acp with OAuth login in SettingsService and LoginService without an open session", async () => {
	const engine = new SessionEngine();
	const runtime = await engine.getModelRuntime();
	const settings = new SettingsService(async () => runtime);

	const providers = await settings.listProviders();
	const agy = providers.find((provider) => provider.id === ANTIGRAVITY_ACP_PROVIDER_ID);
	expect(agy).toBeDefined();
	expect(agy?.name).toBe("Google Antigravity (ACP)");
	expect(Boolean(agy?.oauth)).toBe(true);
	expect(agy?.models.length).toBeGreaterThan(0);

	// Pi 1.8.0 attaches default single-step apiKey.login to all builtin providers; only true multi-step
	// cloud auth providers should expose apiKeyLogin so plain API-key providers stay in the API-key group.
	expect(providers.find((provider) => provider.id === "deepseek")?.apiKeyLogin).toBeUndefined();
	expect(providers.find((provider) => provider.id === "google-vertex")?.apiKeyLogin).toBe(true);
	expect(providers.find((provider) => provider.id === "amazon-bedrock")?.apiKeyLogin).toBe(true);

	const loginSpy = vi.spyOn(runtime, "login").mockResolvedValue({
		type: "oauth",
		access: "marker",
		refresh: "marker",
		expires: Number.MAX_SAFE_INTEGER,
	});
	try {
		const loginService = new LoginService({
			getRuntime: async () => runtime,
			send: vi.fn(),
		});
		const result = await loginService.startLogin("login-1", ANTIGRAVITY_ACP_PROVIDER_ID);
		expect(result).toEqual({ ok: true });
		expect(loginSpy).toHaveBeenCalledWith(
			ANTIGRAVITY_ACP_PROVIDER_ID,
			"oauth",
			expect.objectContaining({
				notify: expect.any(Function),
				prompt: expect.any(Function),
			}),
		);
	} finally {
		loginSpy.mockRestore();
	}
});

it("forwards provider, permission tool, commands, and lifecycle hooks via inline extension factory", async () => {
	const loader = new DefaultResourceLoader({
		cwd: process.cwd(),
		agentDir: getAgentDir(),
		settingsManager: SettingsManager.inMemory(),
		eventBus: createEventBus(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [createAntigravityAcpExtensionFactory()],
	});
	await loader.reload();
	const loaded = loader.getExtensions();
	expect(loaded.errors).toEqual([]);
	expect(
		loaded.runtime.pendingNativeProviderRegistrations.some(
			(entry) => entry.provider.id === ANTIGRAVITY_ACP_PROVIDER_ID,
		),
	).toBe(true);
	const extension = loaded.extensions[0];
	expect(extension).toBeDefined();
	expect(extension?.tools.has("antigravity_acp_permission")).toBe(true);
	expect(extension?.commands.has("antigravity-acp")).toBe(true);
	expect(extension?.commands.has("gemini-acp")).toBe(true);
	expect(extension?.handlers.get("session_start")?.length ?? 0).toBeGreaterThan(0);
	expect(extension?.handlers.get("session_shutdown")?.length ?? 0).toBeGreaterThan(0);
});

it("clears profile-scoped and drone-isolated credentials only for antigravity-acp", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-agy-acp-"));
	const profileDir = join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp");
	const tokenFile = join(profileDir, "acp_token.json");
	const droneAgyDir = join(agentDir, "drone", "antigravity", "gemini", "antigravity-cli");
	const droneTokenFile = join(droneAgyDir, "antigravity-oauth-token");
	try {
		await mkdir(profileDir, { recursive: true });
		await writeFile(tokenFile, JSON.stringify({ refresh_token: "test" }), "utf8");
		await mkdir(droneAgyDir, { recursive: true });
		await writeFile(droneTokenFile, JSON.stringify({ refresh_token: "drone-test" }), "utf8");

		await clearAntigravityAcpCredentialsForProvider("openai-codex", agentDir);
		expect(existsSync(tokenFile)).toBe(true);
		expect(existsSync(droneTokenFile)).toBe(true);

		await clearAntigravityAcpCredentialsForProvider(ANTIGRAVITY_ACP_PROVIDER_ID, agentDir);
		expect(existsSync(profileDir)).toBe(false);
		expect(existsSync(droneTokenFile)).toBe(false);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

it("relogin stashes the old acp_token.json and restores it only when the new login fails", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-agy-relogin-"));
	const tokenFile = join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp", "acp_token.json");
	const seenDuringLogin: boolean[] = [];
	const login = vi.fn(async (outcome: "cancel" | "success" | "partial") => {
		seenDuringLogin.push(existsSync(tokenFile));
		if (outcome !== "cancel") await writeFile(tokenFile, JSON.stringify({ refresh_token: "new" }), "utf8");
		if (outcome !== "success") throw new Error("Antigravity OAuth login cancelled");
		return { type: "oauth" };
	});
	const provider = wrapAntigravityProvider(
		{ id: ANTIGRAVITY_ACP_PROVIDER_ID, auth: { oauth: { login } } } as never,
		async () => ({ authMode: "none" }) as never,
		() => agentDir,
		{ ensureReady: async () => undefined },
	);
	const relogin = (outcome: "cancel" | "success" | "partial") =>
		(provider.auth as unknown as { oauth: { login(i: unknown): Promise<unknown> } }).oauth.login(outcome);
	try {
		await mkdir(dirname(tokenFile), { recursive: true });
		await writeFile(tokenFile, JSON.stringify({ refresh_token: "old" }), "utf8");

		await expect(relogin("cancel")).rejects.toThrow(/cancelled/);
		expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ refresh_token: "old" });
		if (process.platform !== "win32") expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);

		await expect(relogin("partial")).rejects.toThrow(/cancelled/);
		expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ refresh_token: "new" });

		await writeFile(tokenFile, JSON.stringify({ refresh_token: "old" }), "utf8");
		await expect(relogin("success")).resolves.toEqual({ type: "oauth" });
		expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ refresh_token: "new" });
		expect(seenDuringLogin).toEqual([false, false, false]);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

it("serializes overlapping relogins so a cancelled first attempt restores before the second stashes", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-agy-race-"));
	const tokenFile = join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp", "acp_token.json");
	const order: string[] = [];
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	const login = vi.fn(async (attempt: { id: string; signal?: AbortSignal }) => {
		order.push(`${attempt.id}:start:${existsSync(tokenFile)}`);
		if (attempt.id === "first") {
			await firstGate;
			throw new Error("Login cancelled");
		}
		throw new Error("Login cancelled");
	});
	const provider = wrapAntigravityProvider(
		{ id: ANTIGRAVITY_ACP_PROVIDER_ID, auth: { oauth: { login } } } as never,
		async () => ({ authMode: "none" }) as never,
		() => agentDir,
		{ ensureReady: async () => undefined },
	);
	const runLogin = (attempt: { id: string; signal?: AbortSignal }) =>
		(provider.auth as unknown as { oauth: { login(i: unknown): Promise<unknown> } }).oauth.login(attempt);
	try {
		await mkdir(dirname(tokenFile), { recursive: true });
		await writeFile(tokenFile, JSON.stringify({ refresh_token: "old" }), "utf8");

		const p1 = runLogin({ id: "first" });
		const p2 = runLogin({ id: "second" });
		releaseFirst();
		await expect(p1).rejects.toThrow(/cancelled/);
		await expect(p2).rejects.toThrow(/cancelled/);

		expect(order).toEqual(["first:start:false", "second:start:false"]);
		expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ refresh_token: "old" });
		if (process.platform !== "win32") expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

it("aligns LOCAL_AGY_LOGIN_MARKER with upstream isGoogleLoginMarker", async () => {
	const pkgDir = resolveAntigravityPackageDir();
	const jiti = createPiJiti();
	const [constantsMod, authMod] = (await Promise.all([
		jiti.import(resolve(pkgDir, "src/constants.ts")),
		jiti.import(resolve(pkgDir, "src/auth.ts")),
	])) as [{ MANAGED_AUTH_MARKER: string }, { isGoogleLoginMarker: (value: string) => boolean }];

	expect(LOCAL_AGY_LOGIN_MARKER).toBe(`${constantsMod.MANAGED_AUTH_MARKER}:local-agy`);
	expect(authMod.isGoogleLoginMarker(LOCAL_AGY_LOGIN_MARKER)).toBe(true);
	expect(authMod.isGoogleLoginMarker(LEGACY_LOCAL_AGY_LOGIN_MARKER)).toBe(false);
});

it("does not silently swallow relogin failures when local-cli is logged in, while keeping toAuth/resolve/refreshModels bridges", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-agy-local-cli-"));
	const baseToAuth = vi.fn(async () => ({ apiKey: "from-base" }));
	const baseRefresh = vi.fn(async () => undefined);
	let loggedIn = true;
	const provider = wrapAntigravityProvider(
		{
			id: ANTIGRAVITY_ACP_PROVIDER_ID,
			auth: {
				oauth: {
					login: vi.fn(async () => {
						throw new Error("Antigravity did not save a Google login for this Pi profile");
					}),
					toAuth: baseToAuth,
				},
				apiKey: {
					resolve: vi.fn(async () => ({
						auth: { apiKey: LEGACY_LOCAL_AGY_LOGIN_MARKER },
						source: "Pi auth store",
					})),
				},
			},
			refreshModels: baseRefresh,
		} as never,
		async () => ({ authMode: loggedIn ? "local-cli" : "none", loggedIn, account: "a@b.com" }) as never,
		() => agentDir,
		{ ensureReady: async () => undefined },
	);
	const auth = provider.auth as unknown as {
		oauth: {
			login(i: { signal?: AbortSignal }): Promise<Record<string, unknown>>;
			toAuth(c: { access: string }): Promise<{ apiKey: string }>;
		};
		apiKey: {
			resolve(p: unknown): Promise<{ auth: { apiKey: string }; source: string } | undefined>;
		};
	};
	try {
		await expect(auth.oauth.login({})).rejects.toThrow(/did not save a Google login/);

		await expect(auth.oauth.toAuth({ access: LEGACY_LOCAL_AGY_LOGIN_MARKER })).resolves.toEqual({
			apiKey: LOCAL_AGY_LOGIN_MARKER,
		});
		await expect(auth.oauth.toAuth({ access: LOCAL_AGY_LOGIN_MARKER })).resolves.toEqual({
			apiKey: LOCAL_AGY_LOGIN_MARKER,
		});
		expect(baseToAuth).not.toHaveBeenCalled();

		await expect(auth.apiKey.resolve({})).resolves.toEqual({
			auth: { apiKey: LOCAL_AGY_LOGIN_MARKER },
			source: "Pi auth store",
		});

		await provider.refreshModels?.({
			allowNetwork: true,
			credential: {
				type: "oauth",
				access: LOCAL_AGY_LOGIN_MARKER,
				refresh: LOCAL_AGY_LOGIN_MARKER,
				expires: 1,
			},
		} as never);
		expect(baseRefresh).toHaveBeenLastCalledWith(
			expect.objectContaining({ credential: { type: "api_key", key: LOCAL_AGY_LOGIN_MARKER } }),
		);

		loggedIn = false;
		await expect(auth.oauth.toAuth({ access: LOCAL_AGY_LOGIN_MARKER })).rejects.toThrow(
			/未检测到 Google Antigravity 登录状态/,
		);
		await expect(auth.oauth.login({})).rejects.toThrow(/did not save a Google login/);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

it("rejects cancelled relogin (including during ensureReady) and upgrades legacy oauth marker with profile token", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-agy-cancel-local-"));
	const tokenFile = join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp", "acp_token.json");
	const baseRefresh = vi.fn(async () => undefined);
	let abortDuringLogin: AbortController | undefined;
	let abortDuringEnsure: AbortController | undefined;
	const provider = wrapAntigravityProvider(
		{
			id: ANTIGRAVITY_ACP_PROVIDER_ID,
			auth: {
				oauth: {
					login: vi.fn(async () => {
						abortDuringLogin?.abort();
						throw new Error("Antigravity did not save a Google login for this Pi profile");
					}),
				},
			},
			refreshModels: baseRefresh,
		} as never,
		async () => ({ authMode: "local-cli", loggedIn: true, account: "a@b.com" }) as never,
		() => agentDir,
		{
			ensureReady: async () => {
				if (abortDuringEnsure) {
					abortDuringEnsure.abort();
					await new Promise(() => undefined);
				}
			},
		},
	);
	const login = (
		provider.auth as unknown as { oauth: { login(i: { signal?: AbortSignal }): Promise<unknown> } }
	).oauth.login;
	try {
		const preAborted = new AbortController();
		preAborted.abort();
		await expect(login({ signal: preAborted.signal })).rejects.toThrow(/Login cancelled/);

		const midEnsure = new AbortController();
		abortDuringEnsure = midEnsure;
		await expect(login({ signal: midEnsure.signal })).rejects.toThrow(/Login cancelled/);
		abortDuringEnsure = undefined;

		const midLogin = new AbortController();
		abortDuringLogin = midLogin;
		await expect(login({ signal: midLogin.signal })).rejects.toThrow(/Login cancelled/);
		abortDuringLogin = undefined;

		await mkdir(dirname(tokenFile), { recursive: true });
		await writeFile(tokenFile, JSON.stringify({ refresh_token: "profile-tok" }), "utf8");
		await provider.refreshModels?.({
			allowNetwork: true,
			credential: {
				type: "oauth",
				access: LEGACY_LOCAL_AGY_LOGIN_MARKER,
				refresh: LEGACY_LOCAL_AGY_LOGIN_MARKER,
				expires: 1,
			},
		} as never);
		expect(baseRefresh).toHaveBeenLastCalledWith(
			expect.objectContaining({
				credential: expect.objectContaining({
					type: "oauth",
					access: LOCAL_AGY_LOGIN_MARKER,
					refresh: LOCAL_AGY_LOGIN_MARKER,
				}),
			}),
		);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});
