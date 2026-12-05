import { describe, expect, it, vi } from "vitest";
import {
	mergeSyncedModels,
	type ProviderModelSyncDeps,
	parseUpstreamModels,
	syncUpstreamProviderModels,
} from "./provider-model-sync";

function makeDeps(overrides?: Partial<ProviderModelSyncDeps>) {
	const modelsDoc: Record<string, unknown> = { providers: {} };
	const authDoc: Record<string, unknown> = {};
	const refreshLocalModels = vi.fn(async () => undefined);
	const deps: ProviderModelSyncDeps = {
		builtinIds: new Set(["openai", "anthropic", "deepseek", "antigravity-acp", "openai-codex"]),
		readAuth: async () => authDoc,
		readModels: async () => modelsDoc,
		updateModels: async (mutator) => mutator(modelsDoc),
		updateAuth: async (mutator) => mutator(authDoc),
		refreshLocalModels,
		getModelCount: async (providerId) => {
			const providers = modelsDoc.providers as Record<string, { models?: unknown[] }>;
			return providers[providerId]?.models?.length ?? 0;
		},
		...overrides,
	};
	return { deps, modelsDoc, authDoc, refreshLocalModels };
}

describe("parseUpstreamModels & mergeSyncedModels", () => {
	it("parses OpenAI { data } and Anthropic { models }, filters control chars and deduplicates", () => {
		const openai = parseUpstreamModels({
			data: [
				{ id: "gpt-5", name: "GPT 5", context_window: 200_000, capabilities: { vision: true } },
				{ id: "gpt-5", name: "Duplicate" },
				{ id: "bad\nid" },
				{ id: "" },
			],
		});
		expect(openai).toEqual([{ id: "gpt-5", name: "GPT 5", contextWindow: 200_000, imageInput: true }]);

		const anthropic = parseUpstreamModels({
			models: [
				{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5", max_input_tokens: 1_000_000 },
				"claude-haiku-5",
			],
		});
		expect(anthropic).toEqual([
			{ id: "claude-sonnet-5", name: "Claude Sonnet 5", contextWindow: 1_000_000 },
			{ id: "claude-haiku-5" },
		]);
	});

	it("preserves existing user overrides and manually added models during merge", () => {
		const merged = mergeSyncedModels(
			[
				{ id: "gpt-5", contextWindow: 512_000, input: ["text"] },
				{ id: "my-local-model", contextWindow: 32_000 },
			],
			[
				{ id: "gpt-5", name: "GPT-5", contextWindow: 128_000, imageInput: true },
				{ id: "gpt-5-mini", contextWindow: 128_000 },
			],
		);
		expect(merged).toEqual([
			{ id: "gpt-5", name: "GPT-5", contextWindow: 512_000, input: ["text"] },
			{ id: "gpt-5-mini", contextWindow: 128_000 },
			{ id: "my-local-model", contextWindow: 32_000 },
		]);
	});
});

describe("syncUpstreamProviderModels", () => {
	it("retries /v1/models on 404, sends Anthropic headers, saves draft key/baseUrl and preserves modelOverrides", async () => {
		const calls: { url: string; headers: Record<string, string> }[] = [];
		const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
			if (String(url).endsWith("/models") && !String(url).endsWith("/v1/models")) {
				return new Response("not found", { status: 404 });
			}
			return new Response(
				JSON.stringify({
					data: [
						{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5", context_window: 200_000 },
						{ id: "claude-opus-5", input_modalities: ["text", "image"] },
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		const { deps, modelsDoc, authDoc, refreshLocalModels } = makeDeps({ fetchImpl });
		(modelsDoc.providers as Record<string, unknown>).relay = {
			modelOverrides: { "claude-sonnet-5": { contextWindow: 400_000 } },
		};

		const result = await syncUpstreamProviderModels(deps, {
			providerId: "relay",
			baseUrl: "https://relay.example.com",
			apiKey: "sk-draft",
			api: "anthropic-messages",
			name: "My Relay",
		});

		expect(result).toEqual({ synced: 2, total: 2 });
		expect(calls.map((c) => c.url)).toEqual([
			"https://relay.example.com/models",
			"https://relay.example.com/v1/models",
		]);
		expect(calls[1]?.headers["x-api-key"]).toBe("sk-draft");
		expect(calls[1]?.headers["anthropic-version"]).toBe("2023-06-01");
		expect(calls[1]?.headers.Authorization).toBe("Bearer sk-draft");
		expect(authDoc.relay).toEqual({ type: "api_key", key: "sk-draft" });
		expect((modelsDoc.providers as Record<string, unknown>).relay).toEqual({
			name: "My Relay",
			baseUrl: "https://relay.example.com",
			api: "anthropic-messages",
			modelOverrides: { "claude-sonnet-5": { contextWindow: 400_000 } },
			models: [
				{ id: "claude-sonnet-5", name: "Claude Sonnet 5", contextWindow: 200_000 },
				{ id: "claude-opus-5", input: ["text", "image"] },
			],
		});
		expect(refreshLocalModels).toHaveBeenCalledTimes(1);
	});

	it("refreshes local catalog directly for pure local OAuth providers without /models endpoint", async () => {
		const fetchImpl = vi.fn();
		const { deps, refreshLocalModels } = makeDeps({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			getModelCount: async () => 5,
		});
		const result = await syncUpstreamProviderModels(deps, { providerId: "antigravity-acp" });
		expect(result).toEqual({ synced: 5, total: 5 });
		expect(refreshLocalModels).toHaveBeenCalledTimes(1);
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("rejects non-http(s) baseUrl and missing baseUrl for unknown custom providers", async () => {
		const { deps } = makeDeps();
		await expect(syncUpstreamProviderModels(deps, { providerId: "custom-x" })).rejects.toThrow(/Base URL/);
		await expect(
			syncUpstreamProviderModels(deps, { providerId: "custom-x", baseUrl: "file:///etc/passwd" }),
		).rejects.toThrow(/http/);
	});
});
