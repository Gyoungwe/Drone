import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { MCP_PRESETS } from "../mcp-presets";
import { channelOf } from "./define";
import { McpContract } from "./mcp";

const status = {
	version: 1,
	servers: [{ name: "docs", status: "connected", toolCount: 2, resourceCount: 1, disabled: false }],
	totalTools: 2,
	totalResources: 1,
	connectedCount: 1,
	disabledCount: 0,
};

const config = {
	path: "/tmp/.mcp.json",
	cwd: "/tmp/project",
	servers: [
		{
			name: "docs",
			transport: "stdio",
			command: "node",
			disabled: false,
			scope: "project",
			sourcePath: "/tmp/project/.mcp.json",
		},
	],
};

describe("McpContract", () => {
	it("keeps stable channels and validates projections", () => {
		expect(channelOf(McpContract, "getStatus")).toBe("mcp:getStatus");
		expect(channelOf(McpContract, "setServerEnabled")).toBe("mcp:setServerEnabled");
		expect(Check(McpContract.methods.getStatus.args, [])).toBe(true);
		expect(Check(McpContract.methods.getStatus.args, [undefined])).toBe(true);
		expect(Check(McpContract.methods.getStatus.args, [42])).toBe(false);
		expect(Check(McpContract.methods.getStatus.result, status)).toBe(true);
		expect(Check(McpContract.methods.getConfig.result, config)).toBe(true);
	});

	it("declares the existing status event channel and payload", () => {
		expect(McpContract.events).toHaveProperty("event");
		expect(channelOf(McpContract, "event")).toBe("mcp:event");
		expect(Check(McpContract.events.event, { cwd: "/tmp/project", status })).toBe(true);
		expect(Check(McpContract.events.event, { cwd: 42, status })).toBe(false);
	});

	it("rejects malformed mutation arguments", () => {
		expect(Check(McpContract.methods.setServerEnabled.args, ["docs", true])).toBe(true);
		expect(Check(McpContract.methods.setServerEnabled.args, ["docs", false, undefined])).toBe(true);
		expect(Check(McpContract.methods.setServerEnabled.args, ["docs", "true"])).toBe(false);
	});

	it("validates the manifest preview and confirmed-install arguments", () => {
		const url = "https://example.test/mcp.json";
		const sha256 = "b".repeat(64);
		expect(channelOf(McpContract, "previewManifest")).toBe("mcp:previewManifest");
		expect(channelOf(McpContract, "addFromManifest")).toBe("mcp:addFromManifest");
		expect(Check(McpContract.methods.previewManifest.args, [url])).toBe(true);
		expect(Check(McpContract.methods.previewManifest.args, ["http://example.test/mcp.json"])).toBe(false);
		expect(Check(McpContract.methods.addFromManifest.args, [url, sha256])).toBe(true);
		expect(Check(McpContract.methods.addFromManifest.args, [url])).toBe(false);
		const server = { name: "docs", transport: "stdio", command: "npx", args: ["-y", "docs"] };
		const preview = { manifestUrl: url, finalUrl: url, sha256, bytes: 10, server, conflict: false };
		expect(Check(McpContract.methods.previewManifest.result, preview)).toBe(true);
		expect(
			Check(McpContract.methods.previewManifest.result, { ...preview, server: { ...server, env: {} } }),
		).toBe(false);
		const receipt = { manifestUrl: url, finalUrl: url, sha256, server, configPath: "/tmp/mcp.json", config };
		expect(Check(McpContract.methods.addFromManifest.result, receipt)).toBe(true);
	});

	it("accepts all 14 MCP presets including the 6 bio presets and rejects unknown IDs", () => {
		const ids = MCP_PRESETS.map((preset) => preset.id);
		expect(ids).toHaveLength(14);
		for (const bioId of ["biomcp", "tooluniverse", "pubmed", "jupyter", "r-mcptools", "galaxy"]) {
			expect(ids).toContain(bioId);
		}
		for (const id of ids) {
			expect(Check(McpContract.methods.addPreset.args, [id])).toBe(true);
		}
		expect(Check(McpContract.methods.addPreset.args, ["unknown-mcp"])).toBe(false);
		expect(Check(McpContract.methods.addPreset.args, [])).toBe(false);
		expect(Check(McpContract.methods.addPreset.args, ["biomcp", "extra"])).toBe(false);
		expect(Check(McpContract.methods.addPreset.args, [123])).toBe(false);
	});
});
