import { describe, expect, it } from "vitest";
import {
	MemoryTransport,
	RUNNER_PROTOCOL_VERSION,
	RunnerClient,
	validateArtifactManifest,
} from "../src/index";

function response(command: string, data: unknown): string {
	return JSON.stringify({ ok: true, protocolVersion: RUNNER_PROTOCOL_VERSION, command, data });
}

function textOf(value: string | Uint8Array): string {
	return typeof value === "string" ? value : new TextDecoder().decode(value);
}

describe("RunnerClient", () => {
	it("sends fixed runner commands as argv plus JSON stdin and negotiates versions", async () => {
		const transport = new MemoryTransport(async ({ stdin }) => {
			const request = JSON.parse(textOf(stdin ?? ""));
			if (request.command === "version")
				return {
					exitCode: 0,
					stdout: response("version", { runnerVersion: "1.2.0", protocolVersion: 1 }),
					stderr: "",
				};
			if (request.command === "capabilities")
				return { exitCode: 0, stdout: response("capabilities", { scheduler: "direct" }), stderr: "" };
			return {
				exitCode: 0,
				stdout: response(request.command, { pid: 20, processStartedAt: "2026-10-03T00:00:00Z" }),
				stderr: "",
			};
		});
		const client = new RunnerClient(transport, { minRunnerVersion: "1.0.0" });
		const negotiated = await client.negotiate();
		expect(negotiated.capabilities.scheduler).toBe("direct");
		expect(transport.requests.map((request) => request.argv)).toEqual([
			["drone-runner", "version"],
			["drone-runner", "capabilities"],
		]);
		expect(JSON.parse(textOf(transport.requests[0]?.stdin ?? "")).command).toBe("version");
	});
});

describe("artifact manifest", () => {
	it("rejects traversal and symlink entries and verifies checksums", () => {
		const result = validateArtifactManifest(
			{
				version: 1,
				entries: [
					{ path: "report.tsv", bytes: 4, sha256: "a".repeat(64) },
					{ path: "../secret", bytes: 1, sha256: "b".repeat(64) },
					{ path: "link", bytes: 1, sha256: "c".repeat(64), symlink: true },
				],
			},
			{ observed: [{ path: "report.tsv", bytes: 4, sha256: "a".repeat(64) }] },
		);
		expect(result.valid).toBe(false);
		expect(result.errors.some((error) => error.includes("Unsafe"))).toBe(true);
		expect(result.errors.some((error) => error.includes("Symlink"))).toBe(true);
		expect(result.errors.some((error) => error.includes("Missing"))).toBe(true);
	});
});
