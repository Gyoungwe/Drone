import { describe, expect, it, vi } from "vitest";
import { summaryModel } from "../src/session-engine/summary-model";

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
