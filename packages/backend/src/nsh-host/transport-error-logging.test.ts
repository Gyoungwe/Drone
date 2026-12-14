import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { NshPipeServer } from "./transport";

describe("NshPipeServer unhandled RPC error logging", () => {
	it("logs sanitized error name, message, and stack to console.error while returning generic RPC error", async ({
		onTestFinished,
	}) => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		onTestFinished(() => errorSpy.mockRestore());

		const server = new NshPipeServer({
			onInvoke: async () => {
				throw new TypeError("boom api_key=sk-secret1234567890abcd Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig");
			},
		});
		onTestFinished(() => server.close());

		const input = new PassThrough();
		const output = new PassThrough();
		const frames: Array<Record<string, unknown>> = [];
		output.setEncoding("utf8").on("data", (chunk: string) => {
			for (const line of chunk.split("\n")) {
				if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>);
			}
		});

		server.attachStdio(input, output);
		input.write(`${JSON.stringify({ type: "hello", protocolVersion: 1 })}\n`);
		input.write(`${JSON.stringify({ type: "invoke", id: "req-1", method: "sessions.create", args: [] })}\n`);

		await vi.waitFor(() => {
			expect(frames.some((f) => f.type === "result" && f.id === "req-1")).toBe(true);
		});

		const result = frames.find((f) => f.type === "result" && f.id === "req-1");
		expect(result).toEqual({
			type: "result",
			id: "req-1",
			ok: false,
			code: "INTERNAL_ERROR",
			error: "Backend operation failed",
		});

		expect(errorSpy).toHaveBeenCalledTimes(1);
		const logged = String(errorSpy.mock.calls[0]?.[0] ?? "");
		expect(logged).toContain("[nsh-host] unhandled RPC error (sessions.create): TypeError:");
		expect(logged).toContain("[REDACTED]");
		expect(logged).not.toContain("sk-secret1234567890abcd");
		expect(logged).not.toContain("eyJhbGciOiJIUzI1NiJ9");
	});
});
