import { describe, expect, it, vi } from "vitest";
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

	it("asks only the summary model and returns its trimmed text", async () => {
		const runtime = runtimeWith({ stopReason: "stop", content: [{ type: "text", text: " 单细胞分析 " }] });
		const complete = summaryCompleter(
			async () => runtime as never,
			async () => "deepseek/v4-flash",
		);
		expect(await complete("system", "text", 100)).toBe("单细胞分析");
		expect(runtime.completeSimple).toHaveBeenCalledWith(
			flash,
			expect.objectContaining({ systemPrompt: "system" }),
			{ maxTokens: 100, maxRetries: 0 },
		);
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
