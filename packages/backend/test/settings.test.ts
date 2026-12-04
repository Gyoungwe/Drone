import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>();
const agentDir = vi.hoisted(() => (process.platform === "win32" ? "C:\\agent" : "/agent"));

vi.mock("node:fs/promises", () => ({
	readFile: vi.fn(async (path: string) => {
		const value = files.get(path);
		if (value === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		return value;
	}),
	writeFile: vi.fn(async (path: string, data: string) => {
		files.set(path, data);
	}),
	// JsonStore 同目录 tmp+rename 原子写所需的配套原语（内存 Map 模拟）
	mkdir: vi.fn(async () => {}),
	chmod: vi.fn(async () => undefined),
	rename: vi.fn(async (from: string, to: string) => {
		const value = files.get(from);
		if (value === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		files.set(to, value);
		files.delete(from);
	}),
	rm: vi.fn(async () => {}),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
	getAgentDir: () => agentDir,
}));

import { SettingsService } from "../src/settings/settings";

describe("SettingsService provider mutations", () => {
	beforeEach(() => files.clear());

	it("adds a custom provider without starting an unbounded network refresh", async () => {
		const refresh = vi.fn().mockResolvedValue({ aborted: false });
		const settings = new SettingsService(async () => ({ refresh }) as unknown as ModelRuntime);

		await settings.addCustomProvider({
			id: "proxy",
			baseUrl: "https://proxy.example/v1",
			api: "openai-codex-responses",
			models: [{ id: "gpt-5" }],
			apiKey: "secret",
		});

		expect(refresh).toHaveBeenCalledOnce();
		expect(refresh).toHaveBeenCalledWith({ allowNetwork: false });
		expect(JSON.parse(files.get(join(agentDir, "models.json")) ?? "{}").providers.proxy).toMatchObject({
			baseUrl: "https://proxy.example/v1",
			api: "openai-codex-responses",
		});
	});

	function makeSettings() {
		const refresh = vi.fn().mockResolvedValue({ aborted: false });
		const settings = new SettingsService(async () => ({ refresh }) as unknown as ModelRuntime);
		return { settings, refresh };
	}

	async function seedProxy() {
		const { settings, refresh } = makeSettings();
		await settings.addCustomProvider({
			id: "proxy",
			name: "Proxy",
			baseUrl: "https://proxy.example/v1",
			api: "openai-completions",
			models: [{ id: "gpt-5" }],
			apiKey: "secret",
		});
		return { settings, refresh };
	}

	it("updates fields of an existing custom provider, keeping the stored key when blank", async () => {
		const { settings, refresh } = await seedProxy();
		refresh.mockClear();

		await settings.updateCustomProvider({
			id: "proxy",
			name: "Proxy 2",
			baseUrl: "https://proxy2.example/v1",
			api: "openai-responses",
			models: [{ id: "gpt-5" }, { id: "gpt-5-mini" }],
		});

		expect(JSON.parse(files.get(join(agentDir, "models.json")) ?? "{}").providers.proxy).toMatchObject({
			name: "Proxy 2",
			baseUrl: "https://proxy2.example/v1",
			api: "openai-responses",
			models: [{ id: "gpt-5" }, { id: "gpt-5-mini" }],
		});
		// key 留空 = auth.json 原样保留
		expect(JSON.parse(files.get(join(agentDir, "auth.json")) ?? "{}").proxy).toEqual({
			type: "api_key",
			key: "secret",
		});
		expect(refresh).toHaveBeenCalledWith({ allowNetwork: false });
	});

	it("clears the display name when emptied on update", async () => {
		const { settings } = await seedProxy();
		await settings.updateCustomProvider({
			id: "proxy",
			baseUrl: "https://proxy.example/v1",
			api: "openai-completions",
			models: [{ id: "gpt-5" }],
		});
		const entry = JSON.parse(files.get(join(agentDir, "models.json")) ?? "{}").providers.proxy;
		expect(entry).not.toHaveProperty("name");
	});

	it("replaces the key when provided; key untouched when omitted", async () => {
		const { settings } = await seedProxy();

		await settings.updateCustomProvider({
			id: "proxy",
			baseUrl: "https://proxy.example/v1",
			api: "openai-completions",
			models: [{ id: "gpt-5" }],
			apiKey: "new-secret",
		});
		expect(JSON.parse(files.get(join(agentDir, "auth.json")) ?? "{}").proxy.key).toBe("new-secret");

		// 不传 key = 保持不变（删除凭证走 removeCredential/removeCustomProvider）
		await settings.updateCustomProvider({
			id: "proxy",
			baseUrl: "https://proxy.example/v1",
			api: "openai-completions",
			models: [{ id: "gpt-5" }],
		});
		expect(JSON.parse(files.get(join(agentDir, "auth.json")) ?? "{}").proxy.key).toBe("new-secret");
	});

	it("writes per-model metadata (reasoning/contextWindow/maxTokens/input) when provided", async () => {
		const { settings } = makeSettings();
		await settings.addCustomProvider({
			id: "relay",
			baseUrl: "https://www.aicodemirror.ai/v1",
			api: "openai-completions",
			models: [
				{ id: "gpt-5.6-terra", reasoning: true, contextWindow: 256000, maxTokens: 64000, imageInput: true },
				{ id: "gpt-5-mini" },
			],
		});
		const providers = JSON.parse(files.get(join(agentDir, "models.json")) ?? "{}").providers;
		expect(providers.relay.models[0]).toEqual({
			id: "gpt-5.6-terra",
			reasoning: true,
			contextWindow: 256000,
			maxTokens: 64000,
			input: ["text", "image"],
		});
		// 未设置的字段不落盘，跟随 SDK 默认
		expect(providers.relay.models[1]).toEqual({ id: "gpt-5-mini" });
	});

	it("rejects non-positive contextWindow/maxTokens", async () => {
		const { settings } = makeSettings();
		await expect(
			settings.addCustomProvider({
				id: "relay",
				baseUrl: "https://x.example",
				api: "openai-completions",
				models: [{ id: "m", contextWindow: 0 }],
			}),
		).rejects.toThrow("contextWindow");
	});

	it("bounds provider connection tests and aborts the underlying request", async () => {
		vi.useFakeTimers();
		try {
			let observedSignal: AbortSignal | undefined;
			const completeSimple = vi.fn(
				(
					_model: unknown,
					_context: unknown,
					options?: { signal?: AbortSignal; timeoutMs?: number; maxRetries?: number },
				) =>
					new Promise((_, reject) => {
						observedSignal = options?.signal;
						options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					}),
			);
			const runtime = {
				getProviderAuthStatus: () => ({ configured: true }),
				getModel: () => ({ id: "model", provider: "provider" }),
				getModels: () => [],
				completeSimple,
			};
			const settings = new SettingsService(async () => runtime as unknown as ModelRuntime);

			const resultPromise = settings.testProvider("provider", "model");
			await vi.advanceTimersByTimeAsync(15_000);
			await expect(resultPromise).resolves.toEqual({
				ok: false,
				modelId: "model",
				error: "连接测试超时（15 秒）",
			});
			expect(observedSignal?.aborted).toBe(true);
			expect(completeSimple).toHaveBeenCalledWith(
				expect.anything(),
				expect.anything(),
				expect.objectContaining({ timeoutMs: 15_000, maxRetries: 0 }),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("probes a supported current Codex model when no model is supplied", async () => {
		const legacy = { id: "gpt-5.3-codex-spark", provider: "openai-codex" };
		const current = { id: "gpt-6.1-sol", provider: "openai-codex" };
		const completeSimple = vi.fn().mockResolvedValue({ stopReason: "stop" });
		const runtime = {
			getProviderAuthStatus: () => ({ configured: true }),
			getModels: () => [legacy, current],
			getModel: (_provider: string, id: string) => [legacy, current].find((model) => model.id === id),
			completeSimple,
		};
		const settings = new SettingsService(async () => runtime as unknown as ModelRuntime);

		await expect(settings.testProvider("openai-codex")).resolves.toMatchObject({
			ok: true,
			modelId: "gpt-6.1-sol",
		});
		expect(completeSimple).toHaveBeenCalledWith(current, expect.anything(), expect.anything());
	});

	it.each(["stop", "error", "aborted"])(
		"provider probe handles SDK %s results and releases its timer",
		async (stopReason) => {
			vi.useFakeTimers();
			try {
				const runtime = {
					getProviderAuthStatus: () => ({ configured: true }),
					getModel: () => ({ id: "model", provider: "provider" }),
					getModels: () => [],
					completeSimple: vi.fn().mockResolvedValue({ stopReason, errorMessage: "probe failure" }),
				};
				const settings = new SettingsService(async () => runtime as unknown as ModelRuntime);
				const result = await settings.testProvider("provider", "model");
				expect(result.ok).toBe(stopReason === "stop");
				expect(vi.getTimerCount()).toBe(0);
			} finally {
				vi.useRealTimers();
			}
		},
	);
	it("returns the deadline even when a provider adapter ignores cancellation", async () => {
		vi.useFakeTimers();
		try {
			const runtime = {
				getProviderAuthStatus: () => ({ configured: true }),
				getModel: () => ({ id: "model", provider: "provider" }),
				getModels: () => [],
				completeSimple: vi.fn(() => new Promise(() => {})),
			};
			const settings = new SettingsService(async () => runtime as unknown as ModelRuntime);
			const pending = settings.testProvider("provider", "model");
			await vi.advanceTimersByTimeAsync(15_000);
			await expect(pending).resolves.toMatchObject({ ok: false, error: "连接测试超时（15 秒）" });
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("rejects update for unknown or invalid input", async () => {
		const { settings } = await seedProxy();
		await expect(
			settings.updateCustomProvider({
				id: "ghost",
				baseUrl: "https://x.example",
				api: "openai-completions",
				models: [{ id: "m" }],
			}),
		).rejects.toThrow("不存在");
		await expect(
			settings.updateCustomProvider({
				id: "proxy",
				baseUrl: "",
				api: "openai-completions",
				models: [{ id: "m" }],
			}),
		).rejects.toThrow("baseUrl");
	});
});
