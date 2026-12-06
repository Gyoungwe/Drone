import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { extractExecutorErrorFromAssistant } from "./provider-probe-error";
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
