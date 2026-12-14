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
		builtinIds: new Set([
			"openai",
			"anthropic",
			"deepseek",
			"antigravity",
			"google-ai-ultra",
			"openai-codex",
		]),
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
		const result = await syncUpstreamProviderModels(deps, { providerId: "antigravity" });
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
		await expect(
			syncUpstreamProviderModels(deps, {
				providerId: "custom-x",
				baseUrl: "https://user:pass@relay.example/v1",
			}),
		).rejects.toThrow(/内嵌凭据/);
		await expect(
			syncUpstreamProviderModels(deps, { providerId: "__proto__", baseUrl: "https://relay.example/v1" }),
		).rejects.toThrow(/Provider ID/);
	});
});

describe("Google AI Ultra model sync", () => {
	it("prefers refreshNetworkModels over refreshLocalModels when provided", async () => {
		const refreshNetworkModels = vi.fn(async () => undefined);
		const { deps, refreshLocalModels } = makeDeps({ refreshNetworkModels, getModelCount: async () => 7 });
		const res = await syncUpstreamProviderModels(deps, { providerId: "antigravity" });
		expect(res).toEqual({ synced: 7, total: 7 });
		expect(refreshNetworkModels).toHaveBeenCalledOnce();
		expect(refreshLocalModels).not.toHaveBeenCalled();
	});

	it("keeps its built-in catalog without requesting /models", async () => {
		const fetchImpl = vi.fn<typeof fetch>();
		const { deps, refreshLocalModels } = makeDeps({
			fetchImpl,
			getModelCount: async (providerId) => (providerId === "google-ai-ultra" ? 4 : 0),
		});
		const result = await syncUpstreamProviderModels(deps, {
			providerId: "google-ai-ultra",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			api: "google-interactions",
		});
		expect(result).toEqual({ synced: 4, total: 4 });
		expect(refreshLocalModels).toHaveBeenCalledOnce();
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});

describe("syncUpstreamProviderModels security boundaries", () => {
	it("blocks cross-origin and https-to-http redirects so credentials never leak, while allowing same-origin redirects", async () => {
		const crossOriginFetch = vi.fn(
			async () =>
				new Response(null, {
					status: 302,
					headers: { Location: "https://evil.example/steal" },
				}),
		) as unknown as typeof fetch;
		const { deps: d1 } = makeDeps({ fetchImpl: crossOriginFetch });
		await expect(
			syncUpstreamProviderModels(d1, {
				providerId: "relay",
				baseUrl: "https://relay.example/v1",
				apiKey: "sk-top-secret-key",
			}),
		).rejects.toThrow(/跨源重定向/);
		expect(crossOriginFetch).toHaveBeenCalledTimes(1);

		const downgradeFetch = vi.fn(
			async () =>
				new Response(null, {
					status: 301,
					headers: { Location: "http://relay.example/v1/models" },
				}),
		) as unknown as typeof fetch;
		const { deps: d2 } = makeDeps({ fetchImpl: downgradeFetch });
		await expect(
			syncUpstreamProviderModels(d2, {
				providerId: "relay",
				baseUrl: "https://relay.example/v1",
				apiKey: "sk-top-secret-key",
			}),
		).rejects.toThrow(/降级/);

		const sameOriginCalls: string[] = [];
		const sameOriginFetch = vi.fn(async (url: string | URL | Request) => {
			const s = String(url);
			sameOriginCalls.push(s);
			if (s === "https://relay.example/models") {
				return new Response(null, { status: 302, headers: { Location: "/v1/models" } });
			}
			return new Response(JSON.stringify({ data: [{ id: "m-1" }] }), { status: 200 });
		}) as unknown as typeof fetch;
		const { deps: d3 } = makeDeps({ fetchImpl: sameOriginFetch });
		await expect(
			syncUpstreamProviderModels(d3, { providerId: "relay", baseUrl: "https://relay.example" }),
		).resolves.toEqual({ synced: 1, total: 1 });
		expect(sameOriginCalls).toEqual(["https://relay.example/models", "https://relay.example/v1/models"]);
	});
});

describe("syncUpstreamProviderModels redaction and size cap", () => {
	it("enforces response size cap, falls back to stored credential, does not send x-api-key to lookalike host, and redacts apiKey in errors", async () => {
		const seenHeaders: Record<string, string>[] = [];
		const errFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
			return new Response("Invalid key: sk-stored-secret-99999", { status: 401 });
		}) as unknown as typeof fetch;
		const { deps: d1, authDoc } = makeDeps({ fetchImpl: errFetch });
		authDoc.relay = { type: "api_key", key: "sk-stored-secret-99999" };

		await expect(
			syncUpstreamProviderModels(d1, {
				providerId: "relay",
				baseUrl: "https://evil-anthropic.com/v1",
			}),
		).rejects.toSatisfy((err: unknown) => {
			const msg = err instanceof Error ? err.message : String(err);
			return (
				msg.includes("HTTP 401") && msg.includes("[REDACTED]") && !msg.includes("sk-stored-secret-99999")
			);
		});
		expect(seenHeaders[0]?.Authorization).toBe("Bearer sk-stored-secret-99999");
		expect(seenHeaders[0]?.["x-api-key"]).toBeUndefined();

		const bigFetch = vi.fn(
			async () =>
				new Response(JSON.stringify({ data: [] }), {
					status: 200,
					headers: { "content-length": String(5 * 1024 * 1024) },
				}),
		) as unknown as typeof fetch;
		const { deps: d2 } = makeDeps({ fetchImpl: bigFetch });
		await expect(
			syncUpstreamProviderModels(d2, { providerId: "relay", baseUrl: "https://relay.example/v1" }),
		).rejects.toThrow(/4 MB/);
	});
});

describe("parseUpstreamModels & mergeSyncedModels — Strata / llama.cpp / vLLM (P0-5)", () => {
	it("extracts n_ctx, max_model_len, meta.n_ctx_train, reasoning and vision/mmproj signals", () => {
		const parsed = parseUpstreamModels({
			data: [
				{
					id: "qwen4-35b-a3b-ud-iq3_xxs",
					n_ctx: 65_536,
					mmproj: "mmproj-BF16.gguf",
				},
				{
					id: "local-vllm-model",
					max_model_len: 131_072,
					supported_parameters: ["reasoning", "temperature"],
					modalities: ["text", "image"],
				},
				{
					id: "llama-cpp-server-model",
					meta: { n_ctx_train: 262_144, multimodal: true, reasoning: true },
				},
				{
					id: "deepseek-r1-distill",
					context_length: 32_768,
					multimodal: false,
				},
				{
					id: "qwq-32b",
					capabilities: { reasoning: true, vision: true },
				},
			],
		});

		expect(parsed).toEqual([
			{
				id: "qwen4-35b-a3b-ud-iq3_xxs",
				contextWindow: 65_536,
				imageInput: true,
				reasoning: true,
			},
			{
				id: "local-vllm-model",
				contextWindow: 131_072,
				imageInput: true,
				reasoning: true,
			},
			{
				id: "llama-cpp-server-model",
				contextWindow: 262_144,
				imageInput: true,
				reasoning: true,
			},
			{
				id: "deepseek-r1-distill",
				contextWindow: 32_768,
				reasoning: true,
			},
			{
				id: "qwq-32b",
				imageInput: true,
				reasoning: true,
			},
		]);
	});

	it("preserves existing compat while backfilling synced reasoning, contextWindow and image input", () => {
		const merged = mergeSyncedModels(
			[
				{
					id: "qwen4-35b-a3b",
					compat: { thinkingFormat: "qwen" },
				},
			],
			[
				{
					id: "qwen4-35b-a3b",
					contextWindow: 65_536,
					imageInput: true,
					reasoning: true,
				},
			],
		);

		expect(merged).toEqual([
			{
				id: "qwen4-35b-a3b",
				compat: { thinkingFormat: "qwen" },
				contextWindow: 65_536,
				input: ["text", "image"],
				reasoning: true,
			},
		]);
	});
});

describe("parseUpstreamModels — explicit reasoning:false and llama.cpp shapes", () => {
	it("honors explicit reasoning:false and supports llama.cpp object modalities / array capabilities", () => {
		const parsed = parseUpstreamModels({
			data: [
				{
					id: "qwen4-35b-instruct",
					reasoning: false,
					modalities: { vision: true, audio: false },
				},
				{
					id: "deepseek-r1-no-think",
					capabilities: { reasoning: false },
					mmproj: "none",
				},
				{
					id: "local-multimodal",
					capabilities: ["completion", "multimodal"],
				},
			],
		});
		expect(parsed).toEqual([
			{ id: "qwen4-35b-instruct", imageInput: true },
			{ id: "deepseek-r1-no-think" },
			{ id: "local-multimodal", imageInput: true },
		]);
	});
});
