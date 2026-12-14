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

it("recognizes native Pi google-antigravity credentials read-only, exposes vision models, and probes without empty-model error", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-agy-compat-"));
	cleanups.push(() => rm(agentDir, { recursive: true, force: true }));
	process.env.PI_CODING_AGENT_DIR = agentDir;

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

it("resolves google-antigravity credentials and refreshes expired OAuth tokens inside a real ModelRuntime", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-agy-real-rt-"));
	cleanups.push(() => rm(agentDir, { recursive: true, force: true }));
	process.env.PI_CODING_AGENT_DIR = agentDir;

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
		streamSimple: createFakeAgyStream((key) => {
			seenApiKey = key;
		}),
	});
	await runtime.refresh({ allowNetwork: false });

	expect(runtime.getProviderAuthStatus("antigravity").configured).toBe(true);
	expect(runtime.getModel("antigravity", "gemini-2.5-pro")).toBeDefined();
	expect(normalizeAntigravityModelRef("google-antigravity/gemini-2.5-pro")).toBe(
		"antigravity/gemini-2.5-pro",
	);

	const service = new SettingsService(
		async () => runtime,
		async () => ({ account: null }),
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
	const agentDir = await mkdtemp(join(tmpdir(), "drone-agy-fail-rt-"));
	cleanups.push(() => rm(agentDir, { recursive: true, force: true }));
	process.env.PI_CODING_AGENT_DIR = agentDir;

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
			refreshToken: async (cred) => {
				throw new Error(`refresh rejected for ${cred.refresh}`);
			},
			getApiKey: (cred) => cred.access,
		},
		streamSimple: createFakeAgyStream(() => undefined),
	});
	await runtime.refresh({ allowNetwork: false });

	const service = new SettingsService(
		async () => runtime,
		async () => ({ account: null }),
	);
	const res = await service.testProvider("google-antigravity", "gemini-2.5-pro");
	expect(res.ok).toBe(false);
	const afterAuth = JSON.parse(await readFile(authPath, "utf8")) as Record<string, unknown>;
	expect(afterAuth).toEqual(originalAuth);
});
