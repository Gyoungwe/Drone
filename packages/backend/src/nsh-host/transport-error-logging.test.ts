import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { sanitizeSecretText } from "./handlers/settings-guards";
import { NshPipeServer } from "./transport";

function attachCollector(server: NshPipeServer) {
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
	return { input, frames };
}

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

	const { input, frames } = attachCollector(server);
	input.write(`${JSON.stringify({ type: "invoke", id: "req-1", method: "sessions.create", args: [] })}\n`);

	await vi.waitFor(() => {
		expect(frames.some((f) => f.type === "result" && f.id === "req-1")).toBe(true);
	});

	expect(frames.find((f) => f.type === "result" && f.id === "req-1")).toEqual({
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

it("redacts Google OAuth, Basic auth, bare JWT, URL credentials and survives circular or null-prototype throws", async ({
	onTestFinished,
}) => {
	const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
	onTestFinished(() => errorSpy.mockRestore());

	let call = 0;
	const server = new NshPipeServer({
		onInvoke: async () => {
			call += 1;
			if (call === 1) {
				const err = new Error(
					"fail ya29.a0AbVbY6SecretToken Basic dXNlcjpwYXNz eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig12345678 https://alice:supersecret@api.example.com/v1",
				);
				err.name = "Err_sk-secretname123456";
				throw err;
			}
			if (call === 2) {
				const nullProto = Object.create(null) as Record<string, unknown>;
				nullProto.self = nullProto;
				throw nullProto;
			}
			const circular: Record<string, unknown> = {
				toString() {
					throw new Error("boom-toString");
				},
			};
			circular.self = circular;
			throw circular;
		},
	});
	onTestFinished(() => server.close());

	const { input, frames } = attachCollector(server);
	for (const id of ["r1", "r2", "r3"]) {
		input.write(`${JSON.stringify({ type: "invoke", id, method: "test.op", args: [] })}\n`);
	}

	await vi.waitFor(() => {
		expect(frames.filter((f) => f.type === "result").length).toBe(3);
	});

	for (const id of ["r1", "r2", "r3"]) {
		expect(frames.find((f) => f.type === "result" && f.id === id)).toMatchObject({
			ok: false,
			code: "INTERNAL_ERROR",
			error: "Backend operation failed",
		});
	}

	const firstLog = String(errorSpy.mock.calls[0]?.[0] ?? "");
	expect(firstLog).not.toContain("ya29.a0AbVbY6SecretToken");
	expect(firstLog).not.toContain("dXNlcjpwYXNz");
	expect(firstLog).not.toContain("eyJzdWIiOiIxMjM0NTY3OCJ9");
	expect(firstLog).not.toContain("alice:supersecret");
	expect(firstLog).not.toContain("sk-secretname123456");
	expect(errorSpy).toHaveBeenCalledTimes(3);
});

it("survives throwing Error.message getter and redacts 1//, github_pat_, xoxb-, and hyphen-suffixed tokens", async ({
	onTestFinished,
}) => {
	const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
	onTestFinished(() => errorSpy.mockRestore());

	let call = 0;
	const server = new NshPipeServer({
		onInvoke: async () => {
			call += 1;
			if (call === 1) {
				const getterErr = new Error("hidden");
				Object.defineProperty(getterErr, "message", {
					get() {
						throw new Error("getter-exploded");
					},
				});
				throw getterErr;
			}
			throw new Error(
				"leak 1//0gRefreshTokenSecret- ya29.a0AccessSecret- github_pat_11ABCDEF123456 xoxb-12345678-secret",
			);
		},
	});
	onTestFinished(() => server.close());

	const { input, frames } = attachCollector(server);
	for (const id of ["g1", "g2"]) {
		input.write(`${JSON.stringify({ type: "invoke", id, method: "test.redteam", args: [] })}\n`);
	}

	await vi.waitFor(() => {
		expect(frames.filter((f) => f.type === "result").length).toBe(2);
	});
	expect(frames.find((f) => f.type === "result" && f.id === "g1")).toMatchObject({
		ok: false,
		code: "INTERNAL_ERROR",
		error: "Backend operation failed",
	});

	const secondLog = String(errorSpy.mock.calls[1]?.[0] ?? "");
	expect(secondLog).not.toContain("0gRefreshTokenSecret");
	expect(secondLog).not.toContain("a0AccessSecret");
	expect(secondLog).not.toContain("github_pat_11ABCDEF123456");
	expect(secondLog).not.toContain("xoxb-12345678-secret");

	const probeText = sanitizeSecretText(
		"OAuth failed err_sk-secret123456 1//0gRefreshTokenSecret- ya29.a0AccessSecret-",
		"fallback",
	);
	expect(probeText).not.toContain("sk-secret123456");
	expect(probeText).not.toContain("0gRefreshTokenSecret");
	expect(probeText).not.toContain("a0AccessSecret");
});
