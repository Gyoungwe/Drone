import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	disableThinkingOnPayload,
	extractExecutorErrorFromAssistant,
	isExecutorConstructionError,
	planProviderProbe,
} from "./provider-probe-error";
import { SettingsService } from "./settings";

describe("extractExecutorErrorFromAssistant", () => {
	it("extracts agy acp executor error payloads masquerading as normal text", () => {
		const err = extractExecutorErrorFromAssistant({
			stopReason: "stop",
			content: [
				{
					type: "text",
					text: "\n⚠ agent executor error: generating and executing: Error 400, Message: API key not valid. (API_KEY_INVALID)",
				},
			],
		});
		expect(err).toBe("generating and executing: Error 400, Message: API key not valid. (API_KEY_INVALID)");
	});

	it("extracts generic leading warning error payloads and ignores normal replies", () => {
		expect(
			extractExecutorErrorFromAssistant({
				stopReason: "stop",
				content: [{ type: "text", text: "⚠ error: backend unavailable" }],
			}),
		).toBe("backend unavailable");

		expect(
			extractExecutorErrorFromAssistant({
				stopReason: "stop",
				content: [{ type: "text", text: "PONG" }],
			}),
		).toBeUndefined();

		expect(
			extractExecutorErrorFromAssistant({
				stopReason: "stop",
				content: [{ type: "text", text: "Here is a note:\n⚠ error: example only" }],
			}),
		).toBeUndefined();

		expect(
			extractExecutorErrorFromAssistant({
				stopReason: "stop",
				content: [{ type: "text", text: "⚠ agent executor error:" }],
			}),
		).toBe("⚠ agent executor error:");
	});

	it("extracts failed to construct executor payloads (e.g. plan model not specified)", () => {
		const err = extractExecutorErrorFromAssistant({
			stopReason: "stop",
			content: [{ type: "text", text: "⚠ failed to construct executor: plan model not specified" }],
		});
		expect(err).toBe("failed to construct executor: plan model not specified");
		expect(isExecutorConstructionError(err)).toBe(true);
		expect(isExecutorConstructionError("quota exceeded")).toBe(false);
	});

	it("flags empty replies only when requireNonEmptyReply is enabled", () => {
		const empty = { stopReason: "stop", content: [{ type: "text", text: "   " }] };
		expect(extractExecutorErrorFromAssistant(empty)).toBeUndefined();
		expect(extractExecutorErrorFromAssistant(empty, { requireNonEmptyReply: true })).toBe(
			"模型未返回有效内容",
		);
		expect(
			extractExecutorErrorFromAssistant(
				{ stopReason: "length", content: [] },
				{ requireNonEmptyReply: true },
			),
		).toBeUndefined();
		expect(
			extractExecutorErrorFromAssistant(
				{ stopReason: "toolUse", content: [{ type: "toolCall", id: "1", name: "ls", arguments: {} }] },
				{ requireNonEmptyReply: true },
			),
		).toBeUndefined();
	});
});

describe("SettingsService.testProvider executor error detection", () => {
	function makeService(response: Record<string, unknown>) {
		const model = { id: "gemini-4-neon", provider: "antigravity-acp", api: "antigravity-acp" };
		const runtime = {
			getProviderAuthStatus: vi.fn(() => ({ configured: true })),
			getModels: vi.fn(() => [model]),
			getModel: vi.fn(() => model),
			completeSimple: vi.fn(async () => response),
		} as unknown as ModelRuntime;
		return new SettingsService(async () => runtime);
	}

	it("fails when agy acp returns stopReason=stop with executor error text", async () => {
		const service = makeService({
			stopReason: "stop",
			content: [{ type: "text", text: "\n⚠ agent executor error: Error 400, API_KEY_INVALID" }],
		});
		const result = await service.testProvider("antigravity-acp", "gemini-4-neon");
		expect(result).toEqual({
			ok: false,
			modelId: "gemini-4-neon",
			error: "Error 400, API_KEY_INVALID",
		});
	});

	it("fails on empty assistant reply and succeeds on real text", async () => {
		const emptySvc = makeService({ stopReason: "stop", content: [] });
		expect(await emptySvc.testProvider("antigravity-acp", "gemini-4-neon")).toEqual({
			ok: false,
			modelId: "gemini-4-neon",
			error: "模型未返回有效内容",
		});

		const okSvc = makeService({ stopReason: "stop", content: [{ type: "text", text: "pong" }] });
		expect(await okSvc.testProvider("antigravity-acp", "gemini-4-neon")).toEqual({
			ok: true,
			modelId: "gemini-4-neon",
		});
	});
});

describe("SettingsService.testProvider thinking-off (P0-6)", () => {
	it("explicitly disables thinking on non-agy connectivity probes (P0-6)", async () => {
		const strataModel = {
			id: "qwen4-35b-a3b",
			provider: "strata",
			api: "openai-completions",
			baseUrl: "http://10.126.126.5:8080/v1",
			reasoning: true,
		};
		const completeSimple = vi.fn(async (_model, _ctx, options) => {
			const patched = options?.onPayload?.({ model: "qwen4-35b-a3b", messages: [] }, strataModel);
			expect(patched).toEqual({
				model: "qwen4-35b-a3b",
				messages: [],
				enable_thinking: false,
				chat_template_kwargs: { enable_thinking: false },
			});
			return { stopReason: "stop", content: [{ type: "text", text: "pong" }] };
		});
		const runtime = {
			getProviderAuthStatus: vi.fn(() => ({ configured: true })),
			getModels: vi.fn(() => [strataModel]),
			getModel: vi.fn(() => strataModel),
			completeSimple,
		} as unknown as ModelRuntime;

		const service = new SettingsService(async () => runtime);
		const result = await service.testProvider("strata", "qwen4-35b-a3b");
		expect(result).toEqual({ ok: true, modelId: "qwen4-35b-a3b" });
		expect(completeSimple).toHaveBeenCalledTimes(1);
		const callOptions = completeSimple.mock.calls[0]?.[2] as Record<string, unknown>;
		expect("reasoning" in callOptions).toBe(true);
		expect(callOptions.reasoning).toBeUndefined();
		expect(typeof callOptions.onPayload).toBe("function");
	});
});

describe("planProviderProbe & disableThinkingOnPayload thinkingFormat matrix (P0-6)", () => {
	it("respects thinkingFormat and leaves official OpenAI untouched", () => {
		const strata = { id: "qwen4-35b-a3b", provider: "strata", api: "openai-completions" };
		const plan = planProviderProbe("strata", [strata]);
		expect(plan.reasoning).toBeUndefined();
		expect(plan.onPayload?.({ model: "qwen4-35b-a3b" }, strata)).toEqual({
			model: "qwen4-35b-a3b",
			enable_thinking: false,
			chat_template_kwargs: { enable_thinking: false },
		});

		const qwenCompat = {
			id: "qwen4-35b-a3b",
			provider: "custom",
			api: "openai-completions",
			compat: { thinkingFormat: "qwen" },
		};
		expect(disableThinkingOnPayload({ model: "qwen4-35b-a3b" }, qwenCompat)).toEqual({
			model: "qwen4-35b-a3b",
			enable_thinking: false,
		});

		const qwenTemplate = {
			id: "qwen4",
			provider: "local",
			api: "openai-completions",
			compat: { thinkingFormat: "qwen-chat-template" },
		};
		expect(disableThinkingOnPayload({ model: "qwen4" }, qwenTemplate)).toEqual({
			model: "qwen4",
			chat_template_kwargs: { enable_thinking: false },
		});

		const deepseek = {
			id: "deepseek-r1",
			provider: "local",
			api: "openai-completions",
			compat: { thinkingFormat: "deepseek" },
		};
		expect(disableThinkingOnPayload({ model: "deepseek-r1" }, deepseek)).toEqual({
			model: "deepseek-r1",
			thinking: { type: "disabled" },
		});

		const officialOpenAI = {
			id: "gpt-5",
			provider: "openai",
			api: "openai-completions",
			baseUrl: "https://api.openai.com/v1",
		};
		expect(disableThinkingOnPayload({ model: "gpt-5" }, officialOpenAI)).toBeUndefined();
	});
});

describe("disableThinkingOnPayload cloud safety & local llama.cpp (P0-6)", () => {
	it("leaves strict cloud providers untouched and sends local llama.cpp thinking-off fields", () => {
		for (const cloudModel of [
			{
				id: "llama-3.3-70b-versatile",
				provider: "groq",
				api: "openai-completions",
				baseUrl: "https://api.groq.com/openai/v1",
			},
			{
				id: "deepseek-chat",
				provider: "deepseek",
				api: "openai-completions",
				baseUrl: "https://api.deepseek.com",
			},
			{
				id: "grok-3",
				provider: "xai",
				api: "openai-completions",
				baseUrl: "https://api.x.ai/v1",
			},
			{
				id: "gpt-4.1",
				provider: "github-copilot",
				api: "openai-completions",
				baseUrl: "https://api.githubcopilot.com",
			},
			{
				id: "claude-sonnet-4",
				provider: "anthropic",
				api: "anthropic-messages",
				baseUrl: "https://api.anthropic.com",
			},
			{
				id: "gemini-2.5-pro",
				provider: "google",
				api: "google-generative-ai",
			},
		]) {
			expect(
				disableThinkingOnPayload({ model: cloudModel.id }, cloudModel),
				cloudModel.provider,
			).toBeUndefined();
		}

		const localLlama = {
			id: "qwen4-35b-a3b",
			provider: "custom-local",
			api: "openai-completions",
			baseUrl: "http://10.126.126.5:8080/v1",
		};
		expect(disableThinkingOnPayload({ model: "qwen4-35b-a3b" }, localLlama)).toEqual({
			model: "qwen4-35b-a3b",
			enable_thinking: false,
			chat_template_kwargs: { enable_thinking: false },
		});
	});
});

describe("disableThinkingOnPayload compat.thinkingFormat=openai (T894)", () => {
	it("injects reasoning_effort=none for non-official openai-format endpoints", () => {
		const model = {
			id: "qwen4-35b-a3b",
			provider: "custom-openai-compat",
			api: "openai-completions",
			baseUrl: "https://llm.example.com/v1",
			compat: { thinkingFormat: "openai" },
		};
		expect(disableThinkingOnPayload({ model: "qwen4-35b-a3b", messages: [] }, model)).toEqual({
			model: "qwen4-35b-a3b",
			messages: [],
			reasoning_effort: "none",
		});
	});

	it("does not inject reasoning_effort when supportsReasoningEffort is false", () => {
		const model = {
			id: "qwen4-35b-a3b",
			provider: "custom-openai-compat",
			api: "openai-completions",
			baseUrl: "https://llm.example.com/v1",
			compat: { thinkingFormat: "openai", supportsReasoningEffort: false },
		};
		expect(disableThinkingOnPayload({ model: "qwen4-35b-a3b" }, model)).toBeUndefined();
	});

	it("leaves official OpenAI endpoints untouched even with thinkingFormat=openai", () => {
		const officialByProvider = {
			id: "gpt-5",
			provider: "openai",
			api: "openai-completions",
			baseUrl: "https://api.openai.com/v1",
			compat: { thinkingFormat: "openai" },
		};
		expect(disableThinkingOnPayload({ model: "gpt-5" }, officialByProvider)).toBeUndefined();

		const officialByUrl = {
			id: "gpt-5",
			provider: "custom",
			api: "openai-completions",
			baseUrl: "https://api.openai.com/v1",
			compat: { thinkingFormat: "openai" },
		};
		expect(disableThinkingOnPayload({ model: "gpt-5" }, officialByUrl)).toBeUndefined();
	});

	it("does not override explicit reasoning_effort provided by caller", () => {
		const model = {
			id: "qwen4-35b-a3b",
			provider: "custom-openai-compat",
			api: "openai-completions",
			baseUrl: "https://llm.example.com/v1",
			compat: { thinkingFormat: "openai" },
		};
		expect(
			disableThinkingOnPayload({ model: "qwen4-35b-a3b", reasoning_effort: "low" }, model),
		).toBeUndefined();
	});
});

describe("disableThinkingOnPayload thinkingLevelMap guard (T894 review)", () => {
	it("skips reasoning_effort when thinkingLevelMap declares off unsupported and respects string off", () => {
		const kimiModel = {
			id: "kimi-k3",
			provider: "moonshotai",
			api: "openai-completions",
			baseUrl: "https://api.moonshot.ai/v1",
			reasoning: true,
			compat: { thinkingFormat: "openai", supportsReasoningEffort: true },
			thinkingLevelMap: { off: null, low: "low", high: "high" },
		};
		expect(disableThinkingOnPayload({ model: "kimi-k3", messages: [] }, kimiModel)).toBeUndefined();

		const azureModel = {
			id: "deepseek-v4-pro",
			provider: "azure",
			api: "openai-completions",
			reasoning: true,
			compat: { thinkingFormat: "openai" },
			thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: "high" },
		};
		expect(disableThinkingOnPayload({ model: "deepseek-v4-pro", messages: [] }, azureModel)).toBeUndefined();

		const basetenOffSupported = {
			id: "deepseek-ai/DeepSeek-V4-Pro-0813",
			provider: "baseten",
			api: "openai-completions",
			baseUrl: "https://inference.baseten.co/v1",
			reasoning: true,
			compat: { thinkingFormat: "openai", supportsReasoningEffort: true },
			thinkingLevelMap: { off: "none", low: "low", high: "high" },
		};
		expect(
			disableThinkingOnPayload(
				{ model: "deepseek-ai/DeepSeek-V4-Pro-0813", messages: [] },
				basetenOffSupported,
			),
		).toEqual({
			model: "deepseek-ai/DeepSeek-V4-Pro-0813",
			messages: [],
			reasoning_effort: "none",
		});
	});
});
