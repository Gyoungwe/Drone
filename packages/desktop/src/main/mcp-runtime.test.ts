import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MCP_RUNTIME_KIND } from "@drone/shared";
import { expect, it } from "vitest";
import { resolveBundledMcpRuntime } from "./mcp-runtime";

it("reports pi-native MCP runtime with no warnings", () => {
	expect(resolveBundledMcpRuntime()).toEqual({
		mode: MCP_RUNTIME_KIND,
		warnings: [],
	});
});

it("no longer pins pi-mcp-adapter in pi-packages/package.json", () => {
	const manifest = JSON.parse(
		readFileSync(resolve(import.meta.dirname, "../../pi-packages/package.json"), "utf8"),
	) as {
		dependencies?: Record<string, string>;
	};
	expect(manifest.dependencies?.["pi-mcp-adapter"]).toBeUndefined();
});
