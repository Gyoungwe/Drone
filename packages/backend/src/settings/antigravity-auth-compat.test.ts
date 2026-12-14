import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import {
	ANTIGRAVITY_FALLBACK_MODELS,
	createAntigravityCompatCredentialStore,
	normalizeAntigravityModelRef,
} from "../session-engine/antigravity-credential-compat";
import { createFileAuthCredentialStore, ModelRuntime } from "../session-engine/sdk";
import { SettingsService } from "./settings";

const cleanups: Array<() => Promise<void>> = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(async () => {
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	for (const fn of cleanups.splice(0)) await fn();
});

function createFakeAgyStream(onKey: (key: string | undefined) => void) {
	return (
		model: { api: string; id: string; provider: string },
		_ctx: unknown,
		options?: { apiKey?: string },
	) => {
		onKey(options?.apiKey);
		const stream = createAssistantMessageEventStream();
		const msg = {
			role: "assistant" as const,
			api: model.api,
			model: model.id,
			provider: model.provider,
			content: [{ type: "text" as const, text: "pong" }],
			timestamp: Date.now(),
			stopReason: "stop" as const,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: msg }));
		return stream;
	};
}

async function makeTempAgentDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	process.env.PI_CODING_AGENT_DIR = dir;
	return dir;
}

it("recognizes native Pi google-antigravity credentials read-only, exposes vision models, and probes without empty-model error", async () => {
	const agentDir = await makeTempAgentDir("drone-agy-compat-");

	const authPath = join(agentDir, "auth.json");
	const originalAuth = {
		"google-antigravity": {
			type: "oauth",
			access: "ya29.test-access",
			refresh: "1//test-refresh",
			expires: Date.now() + 3_600_000,
			email: "researcher@example.edu",
		},
	};
	await writeFile(authPath, JSON.stringify(originalAuth, null, 2));

	const completeSimple = vi.fn(async () => ({
		stopReason: "stop",
		content: [{ type: "text", text: "pong" }],
	}));
	const fakeRuntime = {
		refresh: vi.fn(async () => ({ aborted: false })),
		getProviders: () => [
			{
				id: "antigravity",
				name: "Antigravity",
				auth: { oauth: { loginLabel: "Google Antigravity", isSubscription: true } },
			},
		],
		getProviderAuthStatus: () => ({ configured: false, source: undefined, label: undefined }),
		getModels: () => [],
		getModel: () => undefined,
		completeSimple,
		logout: vi.fn(async () => undefined),
	};

	const service = new SettingsService(
		async () => fakeRuntime as unknown as ModelRuntime,
		async () => ({ account: null }),
	);

	const providers = await service.listProviders();
	const agy = providers.find((p) => p.id === "antigravity");
	expect(agy?.configured).toBe(true);
	expect(agy?.authLabel).toBe("OAuth · researcher@example.edu");
	expect(agy?.models.some((m) => m.imageInput)).toBe(true);

	expect(await service.testProvider("antigravity")).toEqual({ ok: true, modelId: "gemini-2.5-pro" });
	expect(await service.testProvider("google-antigravity")).toEqual({ ok: true, modelId: "gemini-2.5-pro" });
	expect(completeSimple).toHaveBeenCalledTimes(2);

	const afterAuth = JSON.parse(await readFile(authPath, "utf8")) as Record<string, unknown>;
	expect(afterAuth).toEqual(originalAuth);
});

async function makeRealAgyRuntime(
	authPath: string,
	refreshToken: (cred: { access: string; refresh: string; expires: number }) => Promise<{
		type: "oauth";
		access: string;
		refresh: string;
		expires: number;
	}>,
	onKey: (key: string | undefined) => void = () => undefined,
) {
	const credentials = createAntigravityCompatCredentialStore(createFileAuthCredentialStore(authPath));
	const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
	runtime.registerProvider("antigravity", {
		api: "agy-stream",
		baseUrl: "https://antigravity.google",
		models: [...ANTIGRAVITY_FALLBACK_MODELS],
		oauth: {
			name: "Antigravity",
			isSubscription: true,
			login: async () => {
				throw new Error("not used");
			},
			refreshToken,
			getApiKey: (cred) => cred.access,
		},
		refreshModels: async () => [...ANTIGRAVITY_FALLBACK_MODELS],
		streamSimple: createFakeAgyStream(onKey),
	});
	await runtime.refresh({ allowNetwork: false });
	return runtime;
}

it("resolves google-antigravity credentials and refreshes expired OAuth tokens inside a real ModelRuntime", async () => {
	const agentDir = await makeTempAgentDir("drone-agy-real-rt-");

	const authPath = join(agentDir, "auth.json");
	const originalAuth = {
		"google-antigravity": {
			type: "oauth",
			access: "ya29.expired-legacy-token",
			refresh: "1//legacy-refresh-token-12345",
			expires: Date.now() - 60_000,
			email: "pi-user@example.edu",
		},
	};
	await writeFile(authPath, JSON.stringify(originalAuth, null, 2));

	const refreshedToken = "ya29.fresh-refreshed-token";
	const refreshToken = vi.fn(async (cred: { refresh: string }) => {
		expect(cred.refresh).toBe("1//legacy-refresh-token-12345");
		return {
			type: "oauth" as const,
			access: refreshedToken,
			refresh: cred.refresh,
			expires: Date.now() + 3_600_000,
		};
	});
	let seenApiKey: string | undefined;
	const runtime = await makeRealAgyRuntime(authPath, refreshToken, (key) => {
		seenApiKey = key;
	});

	expect(runtime.getProviderAuthStatus("antigravity").configured).toBe(true);
	expect(runtime.getModel("antigravity", "gemini-2.5-pro")).toBeDefined();
	expect(normalizeAntigravityModelRef("google-antigravity/gemini-2.5-pro")).toBe(
		"antigravity/gemini-2.5-pro",
	);

	const service = new SettingsService(
		async () => runtime,
		async () => ({ account: null }),
		() => true,
	);
	expect(await service.testProvider("google-antigravity", "gemini-2.5-pro")).toEqual({
		ok: true,
		modelId: "gemini-2.5-pro",
	});
	expect(refreshToken).toHaveBeenCalledTimes(1);
	expect(seenApiKey).toBe(refreshedToken);

	const afterAuth = JSON.parse(await readFile(authPath, "utf8")) as Record<string, unknown>;
	expect(afterAuth["google-antigravity"]).toEqual(originalAuth["google-antigravity"]);
	expect(afterAuth.antigravity).toMatchObject({ type: "oauth", access: refreshedToken });
});

it("keeps native google-antigravity intact when OAuth refresh fails without lock deadlock", async () => {
	const agentDir = await makeTempAgentDir("drone-agy-fail-rt-");

	const authPath = join(agentDir, "auth.json");
	const originalAuth = {
		"google-antigravity": {
			type: "oauth",
			access: "ya29.expired-token-fail",
			refresh: "1//legacy-refresh-fail-99999",
			expires: Date.now() - 60_000,
		},
	};
	await writeFile(authPath, JSON.stringify(originalAuth, null, 2));

	const runtime = await makeRealAgyRuntime(authPath, async (cred) => {
		throw new Error(`refresh rejected for ${cred.refresh}`);
	});

	const service = new SettingsService(
		async () => runtime,
		async () => ({ account: null }),
		() => true,
	);
	const res = await service.testProvider("google-antigravity", "gemini-2.5-pro");
	expect(res.ok).toBe(false);
	const afterAuth = JSON.parse(await readFile(authPath, "utf8")) as Record<string, unknown>;
	expect(afterAuth).toEqual(originalAuth);
});

function makeAgyStreamModel(id: string, name: string) {
	return {
		id,
		name,
		provider: "antigravity",
		api: "agy-stream",
		input: ["text"],
		reasoning: true,
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

function makeAgyStreamRuntime(opts: {
	authStatus: { configured: boolean; source?: string; label?: string };
	getModels: () => ReturnType<typeof makeAgyStreamModel>[];
	refresh: ReturnType<typeof vi.fn>;
	completeSimple?: ReturnType<typeof vi.fn>;
}) {
	return {
		refresh: opts.refresh,
		getProviders: () => [
			{
				id: "antigravity",
				name: "Antigravity",
				auth: { oauth: { loginLabel: "Google Antigravity", isSubscription: true } },
			},
		],
		getProviderAuthStatus: () => opts.authStatus,
		getModels: opts.getModels,
		getModel: () => undefined,
		completeSimple: opts.completeSimple ?? vi.fn(),
		logout: vi.fn(async () => undefined),
	} as unknown as ModelRuntime;
}

it("reports agy-stream antigravity as unconfigured and fails fast on test/sync when Drone isolated login is absent even with legacy auth.json entries", async () => {
	const agentDir = await makeTempAgentDir("drone-agy-no-login-");

	await writeFile(
		join(agentDir, "auth.json"),
		JSON.stringify({
			antigravity: { type: "oauth", access: "ya29.stale-antigravity", refresh: "1//stale-refresh" },
			"google-antigravity": { type: "oauth", access: "ya29.stale-legacy", refresh: "1//stale-legacy" },
		}),
	);

	const completeSimple = vi.fn();
	const refresh = vi.fn(async () => ({ aborted: false }));
	const detectAntigravity = vi.fn(async () => ({ account: "keychain-leaked@example.com" }));
	const runtime = makeAgyStreamRuntime({
		authStatus: { configured: true, source: "oauth", label: "OAuth" },
		getModels: () => [makeAgyStreamModel("default", "Antigravity · agy 默认模型")],
		refresh,
		completeSimple,
	});

	const service = new SettingsService(
		async () => runtime,
		detectAntigravity,
		() => false,
	);

	const agy = (await service.listProviders()).find((p) => p.id === "antigravity");
	expect(agy?.configured).toBe(false);
	expect(agy?.authLabel).toBeUndefined();
	expect(detectAntigravity).not.toHaveBeenCalled();

	const testResult = await service.testProvider("antigravity");
	expect(testResult.ok).toBe(false);
	expect(testResult.error).toContain("登录 Google Antigravity");
	expect(completeSimple).not.toHaveBeenCalled();

	refresh.mockClear();
	await expect(service.syncProviderModels({ providerId: "antigravity" })).rejects.toThrow(
		/登录 Google Antigravity/,
	);
	expect(refresh).not.toHaveBeenCalled();
});

it("triggers network refresh with force=true when syncing agy-stream antigravity after Drone isolated login", async () => {
	await makeTempAgentDir("drone-agy-logged-in-");

	let models = [makeAgyStreamModel("default", "Antigravity · agy 默认模型")];
	const refresh = vi.fn(async (opts?: { allowNetwork?: boolean; force?: boolean; signal?: AbortSignal }) => {
		if (opts?.allowNetwork && opts?.force) {
			models = [
				makeAgyStreamModel("gemini-4-neon-medium", "Gemini 4 Neon Medium"),
				makeAgyStreamModel("gemini-4-neon-high", "Gemini 4 Neon High"),
			];
		}
		return { aborted: false };
	});
	const runtime = makeAgyStreamRuntime({
		authStatus: { configured: false },
		getModels: () => models,
		refresh,
	});

	const service = new SettingsService(
		async () => runtime,
		async () => ({ account: "drone-user@example.com" }),
		() => true,
	);

	const agy = (await service.listProviders()).find((p) => p.id === "antigravity");
	expect(agy?.configured).toBe(true);
	expect(agy?.authLabel).toBe("OAuth · drone-user@example.com");

	refresh.mockClear();
	expect(await service.syncProviderModels({ providerId: "antigravity" })).toEqual({ synced: 2, total: 2 });
	expect(refresh).toHaveBeenCalledTimes(1);
	expect(refresh).toHaveBeenCalledWith(
		expect.objectContaining({
			allowNetwork: true,
			force: true,
			providers: ["antigravity"],
			signal: expect.any(AbortSignal),
		}),
	);

	refresh.mockClear();
	expect(await service.syncProviderModels({ providerId: "google-antigravity" })).toEqual({
		synced: 2,
		total: 2,
	});
	expect(refresh).toHaveBeenCalledWith(
		expect.objectContaining({
			allowNetwork: true,
			force: true,
			providers: ["antigravity"],
			signal: expect.any(AbortSignal),
		}),
	);
});

it("never mutates auth.json when forceNetwork listProviders runs with expired legacy google-antigravity and no Drone isolated login", async () => {
	const agentDir = await makeTempAgentDir("drone-agy-no-pollute-");

	const authPath = join(agentDir, "auth.json");
	const originalAuth = {
		"google-antigravity": {
			type: "oauth",
			access: "ya29.expired-legacy-token",
			refresh: "1//expired-legacy-refresh",
			expires: 1000,
			email: "pi-user@example.edu",
		},
	};
	await writeFile(authPath, JSON.stringify(originalAuth, null, 2));

	const refreshToken = vi.fn(async (cred: { access: string; refresh: string; expires: number }) => ({
		type: "oauth" as const,
		...cred,
	}));
	const runtime = await makeRealAgyRuntime(authPath, refreshToken);

	const service = new SettingsService(
		async () => runtime,
		async () => ({ account: null }),
		() => false,
	);

	const agy = (await service.listProviders({ forceNetwork: true })).find((p) => p.id === "antigravity");
	expect(agy?.configured).toBe(false);
	expect(refreshToken).not.toHaveBeenCalled();

	const afterAuth = JSON.parse(await readFile(authPath, "utf8")) as Record<string, unknown>;
	expect(afterAuth).toEqual(originalAuth);
});
