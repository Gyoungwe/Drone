import { describe, expect, it } from "vitest";
import {
	detectSilentContextTruncation,
	estimateContextChars,
	estimateInputTokensFromChars,
	isLocalInferenceEndpoint,
} from "./local-endpoint";

describe("isLocalInferenceEndpoint", () => {
	it.each([
		"http://localhost:11434/v1",
		"https://localhost/v1",
		"http://127.0.0.1:11434/v1",
		"http://127.0.1.1:8080/v1",
		"http://[::1]:11434/v1",
		"http://[0:0:0:0:0:0:0:1]:8080/v1",
		"http://[::ffff:127.0.0.1]:8080/v1",
		"http://[::ffff:10.126.126.5]:8080/v1",
		"http://10.0.0.1:8080/v1",
		"http://10.126.126.5:8080/v1",
		"http://172.16.0.1:8080/v1",
		"http://172.31.255.254:8080/v1",
		"http://192.168.0.1:11434/v1",
		"http://192.168.1.50:1234/v1",
		"http://100.64.0.1:8080/v1",
		"http://100.127.255.254:8080/v1",
	])("recognizes local/LAN/EasyTier/CGNAT endpoint: %s", (url) => {
		expect(isLocalInferenceEndpoint(url)).toBe(true);
	});

	it.each([
		"https://127.0.0.1.evil.com/v1",
		"https://localhost.attacker.org/v1",
		"https://sub.localhost/v1",
		"http://172.15.255.255:8080/v1",
		"http://172.32.0.1:8080/v1",
		"http://100.63.255.255:8080/v1",
		"http://100.128.0.1:8080/v1",
		"http://[::ffff:8.8.8.8]:8080/v1",
		"https://api.openai.com/v1",
		"https://api.anthropic.com/v1",
		"file:///localhost/v1",
		"ftp://127.0.0.1/v1",
		"",
		"   ",
		"not-a-valid-url",
	])("rejects cloud, out-of-range, non-http, or spoofed host: %s", (url) => {
		expect(isLocalInferenceEndpoint(url)).toBe(false);
	});

	it("handles null and undefined safely", () => {
		expect(isLocalInferenceEndpoint(undefined)).toBe(false);
		expect(isLocalInferenceEndpoint(null)).toBe(false);
	});
});

describe("silent context truncation detection", () => {
	it("estimates tokens using ceil(chars / 3.5)", () => {
		expect(estimateInputTokensFromChars(0)).toBe(0);
		expect(estimateInputTokensFromChars(-10)).toBe(0);
		expect(estimateInputTokensFromChars(35_000)).toBe(10_000);
		expect(estimateInputTokensFromChars(35_001)).toBe(10_001);
	});

	it("flags silent truncation when estimatedInput > 6000 and usage.input < 50%", () => {
		const report = detectSilentContextTruncation(10_000, 500);
		expect(report).not.toBeNull();
		expect(report?.estimatedInputTokens).toBe(10_000);
		expect(report?.reportedInputTokens).toBe(500);
		expect(report?.ratio).toBeCloseTo(0.05, 4);
		expect(report?.message).toContain("num_ctx");
		expect(report?.message).toContain("/compact");
	});

	it("does not trigger false positives for healthy usage, small prompts, or missing usage", () => {
		expect(detectSilentContextTruncation(10_000, 9_500)).toBeNull();
		expect(detectSilentContextTruncation(10_000, 5_000)).toBeNull();
		expect(detectSilentContextTruncation(2_000, 500)).toBeNull();
		expect(detectSilentContextTruncation(6_000, 500)).toBeNull();
		expect(detectSilentContextTruncation(10_000, 0)).toBeNull();
		expect(detectSilentContextTruncation(10_000, undefined)).toBeNull();
	});

	it("counts system prompt and messages while excluding the current assistant message and image blobs", () => {
		const currentAssistant = { role: "assistant", content: [{ type: "text", text: "x".repeat(50_000) }] };
		const chars = estimateContextChars(
			"s".repeat(1_000),
			[
				{ role: "user", content: "u".repeat(2_000) },
				{
					role: "user",
					content: [
						{ type: "text", text: "t".repeat(500) },
						{ type: "image", data: "b".repeat(100_000) },
					],
				},
				currentAssistant,
			],
			currentAssistant,
		);
		expect(chars).toBe(3_500);
	});
});
