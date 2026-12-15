import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ModelRegistry,
	PendingNamespace,
	ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { HARNESS_CONTRACT } from "../prompt/contract.ts";
import { classifyEntry } from "./classify.ts";
import { toolEntries } from "./entries.ts";
import { registerLoadTool } from "./load-tool.ts";
import {
	mcpConfigEntries,
	mcpConfigFingerprint,
	mergeMcpConfigEntries,
	pendingMcpEntries,
} from "./mcp-config-entries.ts";
import { DOMAIN_TOKEN_BUDGET, estimateTokens, mcpHintLine } from "./render.ts";
import { buildPreTurnMessage, hintTurn } from "./route-message.ts";
import { createRouterState, refreshIndex } from "./router.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-mcp-cfg-"));
	tempDirs.push(dir);
	return dir;
}

function writeMcpJson(dir: string, mcpServers: Record<string, unknown>): void {
	writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers }));
}

function makeRuntimeTool(
	name: string,
	description: string,
	exposure: "deferred" | "hidden" = "deferred",
): ToolInfo {
	return {
		name,
		description,
		exposure,
		sourceInfo: { source: "mcp", scope: "user", path: "", origin: "top-level" },
	} as unknown as ToolInfo;
}

function makeRefreshState(agentDir: string) {
	const state = createRouterState();
	state.config = {
		agentDir,
		homeDir: agentDir,
		indexDir: join(agentDir, "index"),
		overrides: {},
		pollIntervalMs: 0,
		watcher: { watchFile: vi.fn(), unwatchFile: vi.fn() },
		models: {},
	};
	const emptyRegistry = {
		findOfType: () => undefined,
		getApiKeyForProvider: async () => undefined,
	} as unknown as ModelRegistry;
	return { state, emptyRegistry };
}

function buildCapabilityLoadEntries() {
	return [
		classifyEntry(
			{
				key: "mcp:biomcp",
				kind: "mcp",
				name: "biomcp",
				description: "BioMCP literature and variants search.",
				origin: "mcp",
				scope: "user",
				declaredDomain: "bio-databases",
				exposure: "deferred",
				readiness: "registered",
				tools: Array.from({ length: 30 }, (_, i) => `mcp__biomcp__tool_${i}`),
				fingerprint: "fp-biomcp",
			},
			{},
		),
		classifyEntry(
			{
				key: "mcp:tooluniverse",
				kind: "mcp",
				name: "tooluniverse",
				description: "Harvard ToolUniverse scientific tools.",
				origin: "mcp",
				scope: "user",
				declaredDomain: "bio-databases",
				exposure: "codemode",
				readiness: "pending",
				tools: [],
				fingerprint: "fp-tu",
			},
			{},
		),
		classifyEntry(
			{
				key: "tool:gget_query",
				kind: "tool",
				name: "gget_query",
				description: "Query Ensembl and UniProt.",
				origin: "ext",
				scope: "user",
				declaredDomain: "bio-databases",
				exposure: "deferred",
				tools: ["gget_query"],
				fingerprint: "fp-gget",
			},
			{},
		),
	];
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
	writeMcpJson(agentDir, {
		biomcp: { command: "uvx", args: ["biomcp"], exposure: "deferred" },
		tooluniverse: { command: "uvx", args: ["tooluniverse-mcp"], exposure: "codemode" },
	});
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
	writeMcpJson(agentDir, {
		biomcp: { command: "uvx", args: ["biomcp"], exposure: "deferred" },
		tooluniverse: { command: "uvx", args: ["tooluniverse-mcp"], exposure: "codemode" },
	});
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
	writeMcpJson(agentDir, {
		"string-mcp": { command: "uvx", args: ["string-mcp"], toolExposure: { default: "deferred" } },
		"hidden-mcp": { command: "uvx", args: ["hidden-mcp"], toolExposure: { "*": "hidden" } },
	});
	const cfgEntries = mcpConfigEntries(agentDir);
	expect(cfgEntries.map((e) => e.name)).toEqual(["string-mcp"]);
	expect(cfgEntries[0]).toMatchObject({ exposure: "deferred", readiness: "configured" });

	const runtimeTools: ToolInfo[] = [
		makeRuntimeTool("mcp__string_mcp__get_network", "STRING PPI network"),
		makeRuntimeTool("mcp__string_mcp__revoked_tool", "Revoked hidden tool", "hidden"),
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

it("integrates Pi 1.10.0 getPendingNamespaces with mcp.json classification and marks index dirty on settle", async () => {
	const agentDir = makeTempDir();
	writeMcpJson(agentDir, {
		biomcp: { command: "uvx", args: ["biomcp"], exposure: "deferred" },
		tooluniverse: { command: "uvx", args: ["tooluniverse-mcp"], exposure: "codemode" },
		"open-targets": { url: "https://mcp.platform.opentargets.org/mcp", exposure: "deferred" },
	});

	let resolveReady!: () => void;
	const pendingReady = new Promise<void>((resolve) => {
		resolveReady = resolve;
	});
	const pendingNamespaces: PendingNamespace[] = [
		{ namespace: { name: "mcp__biomcp", aliases: ["biomcp"] }, ready: pendingReady },
		{ namespace: { name: "mcp__tooluniverse", aliases: ["tooluniverse"] }, ready: pendingReady },
		{
			namespace: { name: "mcp__dynamic_kb", aliases: ["dynamic-kb"], description: "Dynamic genomics server" },
			ready: pendingReady,
		},
		{ namespace: { name: "custom_non_mcp" }, ready: pendingReady },
	];

	const runtimeTools: ToolInfo[] = [makeRuntimeTool("mcp__biomcp__search_articles", "Search PubMed")];

	// Priority: registered > pending > configured
	const merged = mergeMcpConfigEntries(
		toolEntries(runtimeTools, new Set()),
		mcpConfigEntries(agentDir),
		pendingMcpEntries(pendingNamespaces),
	).map((e) => classifyEntry(e, {}));

	expect(merged.find((e) => e.name === "biomcp")?.readiness).toBe("registered");
	expect(merged.find((e) => e.name === "tooluniverse")).toMatchObject({
		readiness: "pending",
		exposure: "codemode",
	});
	expect(merged.find((e) => e.name === "tooluniverse")?.description).toContain("ToolUniverse");
	expect(merged.find((e) => e.name === "open-targets")?.readiness).toBe("configured");
	expect(merged.find((e) => e.name === "dynamic-kb")).toMatchObject({
		readiness: "pending",
		description: "Dynamic genomics server",
	});
	expect(merged.find((e) => e.name === "custom_non_mcp")).toBeUndefined();

	const bioEntries = merged.map((e) => ({ ...e, domain: "bio-databases" }));
	expect(mcpHintLine(bioEntries, ["bio-databases"])).toBe(
		"已注册可用 MCP：biomcp (1 tools, use tool_search)；连接中 MCP（可按需等待）：dynamic-kb (use tool_search, 连接中)、tooluniverse (use codemode, 连接中)；已配置等待注册 MCP：open-targets (use tool_search, 等待注册)。",
	);

	// refreshIndex wires pending.ready -> state.dirty = true once settled
	const pi = {
		events: { emit: vi.fn(), on: vi.fn() },
		getAllTools: vi.fn(() => runtimeTools),
		getPendingNamespaces: vi.fn(() => pendingNamespaces),
	} as unknown as ExtensionAPI;
	const { state, emptyRegistry } = makeRefreshState(agentDir);
	await refreshIndex(pi, state, [], emptyRegistry, false, agentDir);
	expect(state.dirty).toBe(false);
	expect(state.entries.find((e) => e.name === "tooluniverse")?.readiness).toBe("pending");

	resolveReady();
	await pendingReady;
	await Promise.resolve();
	expect(state.dirty).toBe(true);
});

it("capability_load renders compact domain tool & MCP pointers from state.entries without calling pi.getAllTools()", async () => {
	let registeredExecute: ((...args: unknown[]) => Promise<{ content: Array<{ text: string }> }>) | undefined;
	const getAllTools = vi.fn(() => {
		throw new Error("capability_load must not re-enumerate pi.getAllTools()");
	});
	const pi = {
		getAllTools,
		appendEntry: vi.fn(),
		registerTool: vi.fn((def: { execute: typeof registeredExecute }) => {
			registeredExecute = def.execute;
		}),
	} as unknown as ExtensionAPI;

	const state = createRouterState();
	state.entries = buildCapabilityLoadEntries();

	registerLoadTool(pi, state);
	expect(registeredExecute).toBeDefined();
	const result = await registeredExecute?.("call-1", { domains: ["bio-databases"] }, undefined, undefined, {
		model: { provider: "openai" },
	});
	const text = result?.content[0]?.text ?? "";
	expect(getAllTools).not.toHaveBeenCalled();
	expect(text).toContain("## Domain tools & MCP");
	expect(text).toContain("biomcp [mcp__biomcp] (30 tools, use tool_search)");
	expect(text).toContain("tooluniverse [mcp__tooluniverse] (connecting, use codemode)");
	expect(text).toContain("gget_query (use tool_search)");
	expect(text).not.toContain("mcp__biomcp__tool_0");
	expect(estimateTokens(text)).toBeLessThanOrEqual(DOMAIN_TOKEN_BUDGET);
});
