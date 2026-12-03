import { describe, expect, it } from "vitest";
import { preferBundledMcpRuntime } from "../src/project/trust-loader";

describe("bundled MCP runtime wins over duplicate pi-mcp-adapter installs", () => {
	const ext = (path: string) => ({ path }) as never;
	it("drops other pi-mcp-adapter copies and keeps everything else", () => {
		const bundled = "/app/resources/pi-packages/node_modules/pi-mcp-adapter/index.ts";
		const base = {
			extensions: [
				ext("<inline:1>"),
				ext("/home/me/.pi/agent/npm/node_modules/pi-mcp-adapter/index.ts"),
				ext(bundled),
				ext("/app/resources/research-workbench/extensions/research-loop.mjs"),
			],
			errors: [],
			runtime: {},
		} as never;
		const result = preferBundledMcpRuntime(bundled)(base) as unknown as { extensions: { path: string }[] };
		expect(result.extensions.map((extension) => extension.path)).toEqual([
			"<inline:1>",
			bundled,
			"/app/resources/research-workbench/extensions/research-loop.mjs",
		]);
	});
});
