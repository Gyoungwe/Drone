import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BUNDLED_MCP_RUNTIME, resolveBundledMcpRuntime } from "./mcp-runtime";

const temp: { root: string } = { root: "" };

beforeEach(() => {
	temp.root = mkdtempSync(join(tmpdir(), "drone-mcp-runtime-"));
});
afterEach(() => {
	rmSync(temp.root, { recursive: true, force: true });
});

function stageAdapter(packageJson: Record<string, unknown>, entry = "index.ts") {
	const dir = join(temp.root, BUNDLED_MCP_RUNTIME.name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, entry), "export default () => {};\n");
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ name: BUNDLED_MCP_RUNTIME.name, ...packageJson }),
	);
	return dir;
}

it("pins the same MCP runtime version that pi-packages stages", () => {
	const pinned = JSON.parse(readFileSync(resolve("pi-packages/package.json"), "utf8")).dependencies;
	expect(pinned).toEqual({ [BUNDLED_MCP_RUNTIME.name]: BUNDLED_MCP_RUNTIME.version });
});

it("resolves the pi extension entry without reading the workbench manifest", () => {
	const dir = stageAdapter({ version: BUNDLED_MCP_RUNTIME.version, pi: { extensions: ["./index.ts"] } });
	expect(resolveBundledMcpRuntime(temp.root)).toEqual({
		mcpRuntimePath: join(dir, "index.ts"),
		warnings: [],
	});
});

it("warns instead of resolving a missing, stale or unreadable runtime", () => {
	expect(resolveBundledMcpRuntime(temp.root).warnings.join("\n")).toMatch(
		/pi-mcp-adapter@5\.1\.0 is not installed/,
	);
	stageAdapter({ version: "5.0.0", pi: { extensions: ["./index.ts"] } });
	expect(resolveBundledMcpRuntime(temp.root)).toEqual({
		warnings: ["MCP runtime pi-mcp-adapter is 5.0.0, expected 5.1.0"],
	});
	writeFileSync(join(temp.root, BUNDLED_MCP_RUNTIME.name, "package.json"), "{");
	expect(resolveBundledMcpRuntime(temp.root).warnings.join("\n")).toMatch(/is unreadable/);
});

it("refuses an extension entry that escapes the package or does not exist", () => {
	stageAdapter({ version: BUNDLED_MCP_RUNTIME.version, pi: { extensions: ["../outside.ts"] } });
	writeFileSync(join(temp.root, "outside.ts"), "export default () => {};\n");
	expect(resolveBundledMcpRuntime(temp.root)).toEqual({
		warnings: ["MCP runtime pi-mcp-adapter has no pi extension entry"],
	});
	stageAdapter({ version: BUNDLED_MCP_RUNTIME.version, pi: { extensions: ["./missing.ts"] } });
	expect(resolveBundledMcpRuntime(temp.root).mcpRuntimePath).toBeUndefined();
});

it("rejects an invalid runtime declaration", () => {
	expect(() => resolveBundledMcpRuntime(temp.root, { name: "../escape", version: "1.0.0" })).toThrow(
		"Invalid bundled MCP runtime package",
	);
});
