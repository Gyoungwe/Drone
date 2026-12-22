import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoginEventPayload } from "@drone/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectAcpIntegrations } from "../nsh-host/handlers/acp-detect";
import { modelHandlers } from "../nsh-host/handlers/models";
import * as nativeAuth from "../nsh-host/handlers/native-auth";
import { authorize } from "../nsh-host/handlers/native-auth";
import { createSettingsHandlers } from "../nsh-host/handlers/settings";
import type { NshHostContext, ProviderAuthInfo } from "../nsh-host/types";
import { droneAntigravityDirs, hasDroneAgyLogin } from "../session-engine/antigravity-cli-login";
import {
	clearLastAgyModelsError,
	fetchDroneAgyModelsFallback,
	readLastAgyModelsError,
} from "../session-engine/provider-entries";
import type { ModelRuntime } from "../session-engine/sdk";
import { type ProviderModelSyncDeps, syncUpstreamProviderModels } from "./provider-model-sync";
import { SettingsService } from "./settings";

const tempDirs: string[] = [];
afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeSyncDeps(fetchImpl: typeof fetch) {
	const modelsDoc: Record<string, unknown> = { providers: {} };
	const deps: ProviderModelSyncDeps = {
		builtinIds: new Set(["openai"]),
		readAuth: async () => ({}),
		readModels: async () => modelsDoc,
		updateModels: async (m) => m(modelsDoc),
		updateAuth: async () => undefined,
		refreshLocalModels: async () => undefined,
		getModelCount: async () => 1,
		fetchImpl,
	};
	return { deps, modelsDoc };
}

describe("Item #561: provider-model-sync non-JSON /v1/models fallback", () => {
	it("falls back same-origin to /v1/models when /models returns 200 HTML SPA page", async () => {
		const seen: string[] = [];
		const fetchImpl = vi.fn(async (url: string | URL | Request) => {
			const s = String(url);
			seen.push(s);
			if (s === "https://ai.youngwe.top/models") {
				return new Response("<!doctype html><html>SPA</html>", {
					status: 200,
					headers: { "content-type": "text/html; charset=utf-8" },
				});
			}
			return new Response(JSON.stringify({ data: [{ id: "gemini-3.8-flash" }, { id: "gpt-5.5" }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;

		const { deps } = makeSyncDeps(fetchImpl);
		const res = await syncUpstreamProviderModels(deps, {
			providerId: "youngwefree",
			baseUrl: "https://ai.youngwe.top",
		});
		expect(res.synced).toBe(2);
		expect(seen).toEqual(["https://ai.youngwe.top/models", "https://ai.youngwe.top/v1/models"]);
	});

	it("does not fall back when baseUrl already ends in /v1", async () => {
		const seen: string[] = [];
		const fetchImpl = vi.fn(async (url: string | URL | Request) => {
			seen.push(String(url));
			return new Response("not-json", { status: 200, headers: { "content-type": "text/plain" } });
		}) as unknown as typeof fetch;

		const { deps } = makeSyncDeps(fetchImpl);
		await expect(
			syncUpstreamProviderModels(deps, { providerId: "relay", baseUrl: "https://relay.example/v1" }),
		).rejects.toThrow(/无效的 JSON/);
		expect(seen).toEqual(["https://relay.example/v1/models"]);
	});
});

it("blocks cross-origin 3xx redirect and https->http downgrade during non-JSON /v1/models fallback without leaking API keys", async () => {
	const seen: string[] = [];
	const fetchCrossOrigin = vi.fn(async (url: string | URL | Request) => {
		const s = String(url);
		seen.push(s);
		if (s === "https://ai.youngwe.top/models") {
			return new Response("<html>SPA</html>", {
				status: 200,
				headers: { "content-type": "text/html" },
			});
		}
		return new Response(null, {
			status: 302,
			headers: { Location: "https://evil.example/v1/models" },
		});
	}) as unknown as typeof fetch;
	const { deps: d1 } = makeSyncDeps(fetchCrossOrigin);
	await expect(
		syncUpstreamProviderModels(d1, {
			providerId: "youngwefree",
			baseUrl: "https://ai.youngwe.top",
			apiKey: "sk-never-leak-cross-origin",
		}),
	).rejects.toThrow(/跨源重定向/);
	expect(seen).toEqual(["https://ai.youngwe.top/models", "https://ai.youngwe.top/v1/models"]);

	const fetchDowngrade = vi.fn(async (url: string | URL | Request) => {
		if (String(url) === "https://ai.youngwe.top/models") {
			return new Response("<html>SPA</html>", { status: 200, headers: { "content-type": "text/html" } });
		}
		return new Response(null, {
			status: 307,
			headers: { Location: "http://ai.youngwe.top/v1/models" },
		});
	}) as unknown as typeof fetch;
	const { deps: d2 } = makeSyncDeps(fetchDowngrade);
	await expect(
		syncUpstreamProviderModels(d2, {
			providerId: "youngwefree",
			baseUrl: "https://ai.youngwe.top",
			apiKey: "sk-never-leak-downgrade",
		}),
	).rejects.toThrow(/降级/);
});

describe("Item #561: Windows agy.exe path", () => {
	it("detectAcpIntegrations finds %LOCALAPPDATA%/agy/bin/agy.exe on win32", async () => {
		const homeDir = await makeTempDir("acp-home-");
		const localAppData = await makeTempDir("acp-local-");
		const binDir = join(localAppData, "agy", "bin");
		await mkdir(binDir, { recursive: true });
		const exe = join(binDir, "agy.exe");
		await writeFile(exe, "stub", "utf8");
		await chmod(exe, 0o755);

		const ctx = {
			backend: {},
			agentDir: homeDir,
			defaultCwd: homeDir,
			workspaceRoots: new Set([homeDir]),
			emitEvent: () => undefined,
		} as NshHostContext;
		const rows = await detectAcpIntegrations(ctx, {
			env: { PATH: "", LOCALAPPDATA: localAppData },
			homeDir,
			platform: "win32",
			execFile: async () => ({ stdout: "1.5.23\n", stderr: "" }),
		});
		expect(rows.find((r) => r.id === "acp:agy")?.binaryPath).toBe(exe);

		const homeFallbackBin = join(homeDir, "AppData", "Local", "agy", "bin");
		await mkdir(homeFallbackBin, { recursive: true });
		const fallbackExe = join(homeFallbackBin, "agy.exe");
		await writeFile(fallbackExe, "stub", "utf8");
		await chmod(fallbackExe, 0o755);
		const fallbackRows = await detectAcpIntegrations(ctx, {
			env: { PATH: "", LOCALAPPDATA: "   " },
			homeDir,
			platform: "win32",
			execFile: async () => ({ stdout: "1.5.23\n", stderr: "" }),
		});
		expect(fallbackRows.find((r) => r.id === "acp:agy")?.binaryPath).toBe(fallbackExe);
	});
});

it("removeCredential('antigravity') clears isolated tokens + google-antigravity even if runtime.logout throws", async () => {
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = await makeTempDir("settings-agy-logout-");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const { geminiDir, appDataDir } = droneAntigravityDirs(agentDir);
		await mkdir(appDataDir, { recursive: true });
		await writeFile(join(appDataDir, "antigravity-oauth-token-unified"), "{}");
		await writeFile(join(geminiDir, "google_accounts.json"), JSON.stringify({ active: "old@a.com" }));
		const authPath = join(agentDir, "auth.json");
		await writeFile(
			authPath,
			JSON.stringify({
				antigravity: { type: "oauth", access: "agy-local", refresh: "agy-local", expires: 1 },
				"google-antigravity": { type: "oauth", access: "old", refresh: "old", expires: 1 },
				youngwefree: { type: "api_key", key: "keep-me" },
			}),
		);

		const runtime = {
			logout: vi.fn(async () => {
				throw new Error("runtime logout exploded");
			}),
			refresh: vi.fn(async () => ({ aborted: false })),
		} as unknown as ModelRuntime;
		const service = new SettingsService(async () => runtime);
		await expect(service.removeCredential("antigravity")).rejects.toThrow("runtime logout exploded");
		expect(hasDroneAgyLogin(agentDir)).toBe(false);
		const saved = JSON.parse(await readFile(authPath, "utf8")) as Record<string, unknown>;
		expect(saved.antigravity).toBeUndefined();
		expect(saved["google-antigravity"]).toBeUndefined();
		expect(saved.youngwefree).toEqual({ type: "api_key", key: "keep-me" });
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	}
});

it("emits auth_changed events for login, logout, and syncUpstreamModels", async () => {
	const events: unknown[] = [];
	const authSpy = vi.spyOn(nativeAuth, "authorize").mockResolvedValue(undefined);
	try {
		const ctx: NshHostContext = {
			backend: {
				settings: {
					listProviders: async () => [
						{ id: "antigravity", name: "Google Antigravity", oauth: true, configured: true, models: [] },
					],
					removeCredential: async () => undefined,
					syncProviderModels: async () => ({ synced: 2, total: 2 }),
					getCatalogError: async () => undefined,
				} as unknown as NonNullable<NshHostContext["backend"]["settings"]>,
				models: {
					getPrefs: async () => ({ hiddenModels: {}, subagentModels: {} }),
				} as unknown as NonNullable<NshHostContext["backend"]["models"]>,
			},
			agentDir: "/tmp/agent",
			defaultCwd: "/tmp",
			workspaceRoots: new Set(["/tmp"]),
			emitEvent: (ev) => events.push(ev),
		};
		const mHandlers = modelHandlers(ctx);
		await mHandlers["settings.authorizeProvider"]("antigravity", "oauth");
		await mHandlers["settings.logoutProvider"]("antigravity");
		const sHandlers = createSettingsHandlers(ctx);
		await sHandlers["settings.syncUpstreamModels"]?.("youngwefree");
		await sHandlers["settings.syncUpstreamModels"]?.("google-antigravity");
		expect(events).toEqual([
			{ type: "auth_changed", provider: "antigravity", action: "login" },
			{ type: "auth_changed", provider: "antigravity", action: "logout" },
			{ type: "auth_changed", provider: "youngwefree", action: "sync" },
			{ type: "auth_changed", provider: "antigravity", action: "sync" },
		]);
		for (const ev of events) {
			expect(Object.keys(ev as Record<string, unknown>).sort()).toEqual(["action", "provider", "type"]);
		}
	} finally {
		authSpy.mockRestore();
	}
});

it("still emits auth_changed logout on failed logout/re-auth and redacts secrets in catalog errors", async () => {
	const events: unknown[] = [];
	const authSpy = vi.spyOn(nativeAuth, "authorize").mockRejectedValue(new Error("user cancelled"));
	try {
		const invalidateCatalogCache = vi.fn();
		const ctx: NshHostContext = {
			backend: {
				settings: {
					listProviders: async () => [
						{ id: "antigravity", name: "Google Antigravity", oauth: true, configured: true, models: [] },
					],
					invalidateCatalogCache,
					removeCredential: async () => {
						throw new Error("runtime logout failed");
					},
				} as unknown as NonNullable<NshHostContext["backend"]["settings"]>,
				models: {
					getPrefs: async () => ({ hiddenModels: {}, subagentModels: {} }),
				} as unknown as NonNullable<NshHostContext["backend"]["models"]>,
			},
			agentDir: "/tmp/agent",
			defaultCwd: "/tmp",
			workspaceRoots: new Set(["/tmp"]),
			emitEvent: (ev) => events.push(ev),
		};
		const mHandlers = modelHandlers(ctx);
		await expect(mHandlers["settings.authorizeProvider"]("antigravity", "oauth")).rejects.toThrow(
			"user cancelled",
		);
		expect(invalidateCatalogCache).toHaveBeenCalledTimes(1);
		await expect(mHandlers["settings.logoutProvider"]("antigravity")).rejects.toThrow(
			"runtime logout failed",
		);
		expect(events).toEqual([
			{ type: "auth_changed", provider: "antigravity", action: "logout" },
			{ type: "auth_changed", provider: "antigravity", action: "logout" },
		]);

		const runtime = {
			getError: () => "models.json parse error near Authorization: Bearer ya29.secret_catalog_tok",
		} as unknown as ModelRuntime;
		const svc = new SettingsService(async () => runtime);
		const safeErr = await svc.getCatalogError();
		expect(safeErr).toBeDefined();
		expect(safeErr).not.toContain("ya29.secret_catalog_tok");
	} finally {
		authSpy.mockRestore();
	}
});

describe("Item #561: native-auth dedupe & agy error surfacing", () => {
	it("skips duplicate browser launch in native-auth when auth_url indicates native browser mode", async () => {
		const promptUser = vi.fn(async () => "");
		let listener: ((payload: LoginEventPayload) => void) | null = null;
		const backend: NshHostContext["backend"] = {
			sessions: {
				onLoginEvent: (cb: (payload: LoginEventPayload) => void) => {
					listener = cb;
					return () => {
						listener = null;
					};
				},
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
			login: {
				startLogin: async (loginId: string) => {
					listener?.({
						loginId,
						kind: "event",
						event: {
							type: "auth_url",
							url: "https://accounts.google.com/o/oauth2/auth",
							instructions: "如果浏览器未自动打开，请点击此链接完成登录",
						},
					});
					return { ok: true };
				},
				respond: vi.fn(),
				cancel: vi.fn(),
			} as unknown as NonNullable<NshHostContext["backend"]["login"]>,
		};
		const provider: ProviderAuthInfo = {
			provider: "antigravity",
			label: "Google Antigravity",
			authKind: "oauth",
			connected: false,
		};
		await authorize(backend, provider, promptUser);
		expect(promptUser).not.toHaveBeenCalled();
	});

	it("records readable auth verification error from fetchDroneAgyModelsFallback", async () => {
		const agentDir = await makeTempDir("agy-models-err-");
		clearLastAgyModelsError(agentDir);
		const models = await fetchDroneAgyModelsFallback(agentDir, undefined, {
			resolveAgyBinary: () => "/usr/local/bin/agy",
			execAgyModels: async () => {
				throw Object.assign(new Error("exit 1"), { stderr: "403 Account verification is required" });
			},
		});
		expect(models).toEqual([]);
		expect(readLastAgyModelsError(agentDir)).toContain("Account verification is required");
		clearLastAgyModelsError(agentDir);
		expect(readLastAgyModelsError(agentDir)).toBeUndefined();
	});
});
