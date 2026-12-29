import { describe, expect, it, vi } from "vitest";
import { LanEndpointGuard } from "../src/session-engine/lan-endpoint-guard";
import { summaryCompleter, summaryModel } from "../src/session-engine/summary-model";

const flash = { id: "v4-flash", provider: "deepseek" };

describe("summaryModel", () => {
	it("returns undefined when no summary model is configured (caller keeps the session model)", async () => {
		const runtime = { getModel: vi.fn() };
		expect(await summaryModel(runtime, async () => undefined)).toBeUndefined();
		expect(await summaryModel(runtime, undefined)).toBeUndefined();
		expect(runtime.getModel).not.toHaveBeenCalled();
	});

	it("resolves provider/model through the runtime registry", async () => {
		const runtime = { getModel: vi.fn(() => flash) };
		expect(await summaryModel(runtime, async () => "deepseek/v4-flash")).toBe(flash);
		expect(runtime.getModel).toHaveBeenCalledWith("deepseek", "v4-flash");
	});

	it("fails loudly when the configured model is gone instead of silently using the session model", async () => {
		const runtime = { getModel: vi.fn(() => undefined) };
		await expect(summaryModel(runtime, async () => "deepseek/retired")).rejects.toThrow("deepseek/retired");
	});
});

describe("summaryCompleter", () => {
	const runtimeWith = (response: unknown) => ({
		getModel: vi.fn(() => flash),
		completeSimple: vi.fn(async () => response),
	});

	it("returns null without touching the runtime when no summary model is configured", async () => {
		const getRuntime = vi.fn();
		expect(await summaryCompleter(getRuntime, async () => undefined)("system", "text", 100)).toBeNull();
		expect(getRuntime).not.toHaveBeenCalled();
	});

	it("asks only the summary model with thinking disabled and returns its trimmed text", async () => {
		const runtime = runtimeWith({ stopReason: "stop", content: [{ type: "text", text: " 单细胞分析 " }] });
		const complete = summaryCompleter(
			async () => runtime as never,
			async () => "deepseek/v4-flash",
		);
		expect(await complete("system", "text", 100)).toBe("单细胞分析");
		expect(runtime.completeSimple).toHaveBeenCalledWith(
			flash,
			expect.objectContaining({ systemPrompt: "system" }),
			expect.objectContaining({
				maxTokens: 100,
				maxRetries: 0,
				reasoning: undefined,
				onPayload: expect.any(Function),
			}),
		);
		const callOptions = runtime.completeSimple.mock.calls[0]?.[2] as Record<string, unknown>;
		expect("reasoning" in callOptions).toBe(true);
		expect(callOptions.reasoning).toBeUndefined();
	});

	it("throws the model error instead of returning empty text", async () => {
		const runtime = runtimeWith({ stopReason: "error", errorMessage: "quota exceeded", content: [] });
		const complete = summaryCompleter(
			async () => runtime as never,
			async () => "deepseek/v4-flash",
		);
		await expect(complete("system", "text", 100)).rejects.toThrow("quota exceeded");
	});
});

describe("summaryCompleter thinking-off (T894)", () => {
	it("passes disableThinking onPayload for compat.thinkingFormat=openai endpoints", async () => {
		const openaiCompatModel = {
			id: "qwen4-35b-a3b",
			provider: "custom-openai-compat",
			api: "openai-completions",
			baseUrl: "https://llm.example.com/v1",
			compat: { thinkingFormat: "openai" },
		};
		const completeSimple = vi.fn(async () => ({
			stopReason: "stop",
			content: [{ type: "text", text: "摘要内容" }],
		}));
		const complete = summaryCompleter(
			async () => ({ getModel: vi.fn(() => openaiCompatModel), completeSimple }) as never,
			async () => "custom-openai-compat/qwen4-35b-a3b",
		);
		expect(await complete("system", "text", 256)).toBe("摘要内容");
		const opts = completeSimple.mock.calls[0]?.[2] as {
			reasoning?: unknown;
			onPayload?: (payload: unknown, model?: unknown) => unknown;
		};
		expect("reasoning" in opts).toBe(true);
		expect(opts.reasoning).toBeUndefined();
		expect(opts.onPayload?.({ model: "qwen4-35b-a3b", messages: [] }, openaiCompatModel)).toEqual({
			model: "qwen4-35b-a3b",
			messages: [],
			reasoning_effort: "none",
		});
	});

	it("passes disableThinking onPayload for local OpenAI-compatible endpoints", async () => {
		const localModel = {
			id: "qwen4-35b-a3b",
			provider: "strata",
			api: "openai-completions",
			baseUrl: "http://10.126.126.5:8080/v1",
		};
		const completeSimple = vi.fn(async () => ({
			stopReason: "stop",
			content: [{ type: "text", text: "本地摘要" }],
		}));
		const complete = summaryCompleter(
			async () => ({ getModel: vi.fn(() => localModel), completeSimple }) as never,
			async () => "strata/qwen4-35b-a3b",
			{ lanGuard: new LanEndpointGuard({ probe: async () => undefined }) },
		);
		expect(await complete("system", "text", 128)).toBe("本地摘要");
		const opts = completeSimple.mock.calls[0]?.[2] as {
			reasoning?: unknown;
			onPayload?: (payload: unknown, model?: unknown) => unknown;
		};
		expect("reasoning" in opts).toBe(true);
		expect(opts.reasoning).toBeUndefined();
		expect(opts.onPayload?.({ model: "qwen4-35b-a3b", messages: [] }, localModel)).toEqual({
			model: "qwen4-35b-a3b",
			messages: [],
			enable_thinking: false,
			chat_template_kwargs: { enable_thinking: false },
		});
	});
});
