import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { HARNESS_CONTRACT } from "../prompt/contract.ts";
import { classifyEntry } from "./classify.ts";
import { toolEntries } from "./entries.ts";
import { mcpConfigEntries, mcpConfigFingerprint, mergeMcpConfigEntries } from "./mcp-config-entries.ts";
import { mcpHintLine } from "./render.ts";
import { buildPreTurnMessage, hintTurn } from "./route-message.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-mcp-cfg-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

it("indexes deferred/codemode servers from mcp.json and .pi/mcp.json without leaking env/headers", () => {
	const agentDir = makeTempDir();
	const cwd = makeTempDir();
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				biomcp: {
					command: "uvx",
					args: ["--from", "biomcp-python", "biomcp", "run"],
					exposure: "deferred",
					env: { SECRET_API_KEY: "super-secret-value-123" },
				},
				tooluniverse: { command: "uvx", args: ["tooluniverse-mcp"], exposure: "codemode" },
				"custom-http": {
					url: "https://mcp.example.org/v1?token=should-not-leak",
					headers: { Authorization: "Bearer top-secret-bearer" },
				},
				"disabled-one": { command: "uvx", args: ["disabled-mcp"], enabled: false },
			},
		}),
	);
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "mcp.json"),
		JSON.stringify({ mcpServers: { "open-targets": { url: "https://mcp.platform.opentargets.org/mcp" } } }),
	);

	const entries = mcpConfigEntries(agentDir, cwd);
	expect(entries.map((e) => e.name).sort()).toEqual([
		"biomcp",
		"custom-http",
		"open-targets",
		"tooluniverse",
	]);
	const serialized = JSON.stringify(entries);
	expect(serialized).not.toContain("super-secret-value-123");
	expect(serialized).not.toContain("top-secret-bearer");
	expect(serialized).not.toContain("should-not-leak");
	expect(entries.find((e) => e.name === "biomcp")).toMatchObject({
		exposure: "deferred",
		scope: "user",
		readiness: "configured",
	});
	expect(entries.find((e) => e.name === "tooluniverse")?.exposure).toBe("codemode");
	expect(entries.find((e) => e.name === "open-targets")?.scope).toBe("project");
	expect(entries.find((e) => e.name === "custom-http")?.description).toContain("mcp.example.org");
});

it("tolerates missing or corrupt mcp.json and updates fingerprint on change", () => {
	const agentDir = makeTempDir();
	expect(mcpConfigEntries(agentDir)).toEqual([]);
	const fpMissing = mcpConfigFingerprint(agentDir);

	const mcpPath = join(agentDir, "mcp.json");
	writeFileSync(mcpPath, "{not-valid-json");
	expect(mcpConfigEntries(agentDir)).toEqual([]);
	const fpCorrupt = mcpConfigFingerprint(agentDir);
	expect(fpCorrupt).not.toBe(fpMissing);

	writeFileSync(mcpPath, JSON.stringify({ mcpServers: { pubmed: { command: "uvx", args: ["pubmed"] } } }));
	const fpValid = mcpConfigFingerprint(agentDir);
	expect(fpValid).not.toBe(fpCorrupt);
	expect(mcpConfigEntries(agentDir)).toHaveLength(1);
});

it("deduplicates and enriches runtime mcp entries instead of duplicating them", () => {
	const agentDir = makeTempDir();
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				biomcp: { command: "uvx", args: ["biomcp"], exposure: "deferred" },
				tooluniverse: { command: "uvx", args: ["tooluniverse-mcp"], exposure: "codemode" },
			},
		}),
	);
	const merged = mergeMcpConfigEntries(
		[
			{
				key: "mcp:biomcp",
				kind: "mcp",
				name: "biomcp",
				description: "MCP server biomcp",
				origin: "mcp",
				scope: "user",
				tools: ["mcp__biomcp__search"],
				fingerprint: "abc",
			},
		],
		mcpConfigEntries(agentDir),
	);
	expect(merged).toHaveLength(2);
	const biomcp = merged.find((e) => e.name === "biomcp");
	expect(biomcp?.tools).toEqual(["mcp__biomcp__search"]);
	expect(biomcp?.exposure).toBe("deferred");
	expect(biomcp?.description).toContain("PubMed");
});

it("renders configured-only vs registered MCP hints accurately without falsely claiming readiness", () => {
	const agentDir = makeTempDir();
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				biomcp: { command: "uvx", args: ["biomcp"], exposure: "deferred" },
				tooluniverse: { command: "uvx", args: ["tooluniverse-mcp"], exposure: "codemode" },
			},
		}),
	);
	const staticIndexed = mcpConfigEntries(agentDir).map((e) =>
		classifyEntry(e, { "mcp:biomcp": "bio-databases", "mcp:tooluniverse": "bio-databases" }),
	);
	expect(mcpHintLine(staticIndexed, ["bio-databases"])).toBe(
		"已配置等待注册 MCP：biomcp (use tool_search, 等待注册)、tooluniverse (use codemode, 等待注册)。",
	);
	expect(mcpHintLine(staticIndexed, ["bio-databases"])).not.toContain("已就绪");
	expect(mcpHintLine(staticIndexed, ["writing"])).toBeUndefined();

	const mixed = mergeMcpConfigEntries(
		[
			{
				key: "mcp:biomcp",
				kind: "mcp",
				name: "biomcp",
				description: "MCP server biomcp",
				origin: "mcp",
				scope: "user",
				readiness: "registered",
				tools: ["mcp__biomcp__search", "mcp__biomcp__fetch"],
				fingerprint: "abc",
			},
		],
		mcpConfigEntries(agentDir),
	).map((e) => classifyEntry(e, { "mcp:biomcp": "bio-databases", "mcp:tooluniverse": "bio-databases" }));
	expect(mcpHintLine(mixed, ["bio-databases"])).toBe(
		"已注册可用 MCP：biomcp (2 tools, use tool_search)；已配置等待注册 MCP：tooluniverse (use codemode, 等待注册)。",
	);

	const turn = hintTurn(new Set(), { domains: ["bio-databases"], source: "rule", confidence: 0.9 }, false);
	const msg = buildPreTurnMessage(turn, undefined, undefined, undefined, false, mixed);
	expect(msg?.message?.content).toContain("已注册可用 MCP：biomcp (2 tools, use tool_search)");
	expect(msg?.message?.content).toContain("已配置等待注册 MCP：tooluniverse (use codemode, 等待注册)");
});

it("merges hyphen/underscore MCP aliases (string-mcp vs string_mcp), handles object toolExposure, and excludes hidden tools", () => {
	const agentDir = makeTempDir();
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				"string-mcp": { command: "uvx", args: ["string-mcp"], toolExposure: { default: "deferred" } },
				"hidden-mcp": { command: "uvx", args: ["hidden-mcp"], toolExposure: { "*": "hidden" } },
			},
		}),
	);
	const cfgEntries = mcpConfigEntries(agentDir);
	expect(cfgEntries.map((e) => e.name)).toEqual(["string-mcp"]);
	expect(cfgEntries[0]).toMatchObject({ exposure: "deferred", readiness: "configured" });

	const runtimeTools: ToolInfo[] = [
		{
			name: "mcp__string_mcp__get_network",
			description: "STRING PPI network",
			exposure: "deferred",
			sourceInfo: { source: "mcp", scope: "user", path: "", origin: "top-level" },
		} as unknown as ToolInfo,
		{
			name: "mcp__string_mcp__revoked_tool",
			description: "Revoked hidden tool",
			exposure: "hidden",
			sourceInfo: { source: "mcp", scope: "user", path: "", origin: "top-level" },
		} as unknown as ToolInfo,
	];
	const runtimeEntries = toolEntries(runtimeTools, new Set());
	const merged = mergeMcpConfigEntries(runtimeEntries, cfgEntries);
	expect(merged).toHaveLength(1);
	expect(merged[0]).toMatchObject({
		kind: "mcp",
		readiness: "registered",
		exposure: "deferred",
		tools: ["mcp__string_mcp__get_network"],
	});
	expect(merged[0]?.description).toContain("STRING");
});

it("includes MCP/Skill-first rule in HARNESS_CONTRACT", () => {
	expect(HARNESS_CONTRACT).toContain("tool_search");
	expect(HARNESS_CONTRACT).toContain("codemode");
	expect(HARNESS_CONTRACT).toContain("capability-request");
});
