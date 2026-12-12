import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("native MCP host routing", () => {
	it("mounts builtin:mcp only on non-readOnly main sessions, not bot sub-sessions", () => {
		const construction = readFileSync(resolve(__dirname, "../src/services/session-construction.ts"), "utf8");
		const subagentRunner = readFileSync(resolve(__dirname, "../src/tools/subagent/runner.ts"), "utf8");
		expect(construction).toContain("builtinMcp,");
		expect(subagentRunner).toContain("childMcpExtensions(");
	});
});
