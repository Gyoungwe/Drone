import type { JsonRpcMessage, McpTransport, McpTransportMessageListener } from "@earendil-works/pi-mcp";
import {
	TURN_GATE_POLICY_CHANNEL,
	type TurnGatePolicy,
	type TurnGatePolicyRequest,
} from "@gyoungwe/drone-contracts";
import { expect, it, vi } from "vitest";
import { createLazyMcpExtension } from "./mcp-lazy-extension";
import { McpResourceToolAggregator } from "./mcp-lazy-resources";
import { HostMcpTransportPool } from "./mcp-transport-pool";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	McpServerEntry,
	ToolDefinition,
} from "./sdk";

function makeResourceTransport(serverName: string): McpTransport {
	const listeners = new Set<McpTransportMessageListener>();
	return {
		start: async () => undefined,
		async send(message: unknown) {
			const msg = message as { id?: unknown; method?: string; params?: { uri?: string } };
			if (msg.id === undefined) return;
			const result =
				msg.method === "initialize"
					? {
							protocolVersion: "2025-03-26",
							capabilities: { tools: {}, resources: {} },
							serverInfo: { name: serverName, version: "1.0.0" },
						}
					: msg.method === "tools/list"
						? {
								tools: [
									{
										name: "ping",
										description: `Ping ${serverName}`,
										inputSchema: { type: "object", properties: {} },
									},
								],
							}
						: msg.method === "resources/list"
							? { resources: [{ uri: `res://${serverName}/doc`, name: `${serverName}-doc` }] }
							: msg.method === "resources/read"
								? { contents: [{ uri: msg.params?.uri ?? "", text: `body:${serverName}` }] }
								: {};
			queueMicrotask(() => {
				for (const fn of listeners) fn({ jsonrpc: "2.0", id: msg.id, result } as JsonRpcMessage);
			});
		},
		close: async () => undefined,
		onMessage(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		onError: () => () => undefined,
		onClose: () => () => undefined,
	};
}

function makeHarness() {
	const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => unknown>>();
	const tools = new Map<string, ToolDefinition>();
	tools.set("tool_search", {
		name: "tool_search",
		exposure: "direct",
		reachesTools: () => "all",
	} as unknown as ToolDefinition);
	let active = ["tool_search"];
	const pi = {
		on(ev: string, fn: (ev: unknown, ctx: ExtensionContext) => unknown) {
			handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
		},
		registerTool(def: ToolDefinition) {
			tools.set(def.name, def);
		},
		registerToolRenderer: () => undefined,
		registerCommand: () => undefined,
		getAllTools: () => [...tools.values()],
		getActiveTools: () => [...active],
		setActiveTools: (n: string[]) => {
			active = [...n];
		},
		getMcpServers: () => [],
		registerPendingNamespace: () => undefined,
		getPendingNamespaces: () => [],
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd: "/tmp/project",
		mode: "rpc",
		hasUI: true,
		isProjectTrusted: () => false,
		ui: { notify: vi.fn(), setStatus: vi.fn() },
	} as unknown as ExtensionToolContext;
	const emit = async (ev: string, payload: unknown = {}) => {
		for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
	};
	return { pi, ctx, tools, emit };
}

it("preserves mcp_servers prompt, aggregates resource tools across eager + 2 lazy servers, and cleans up on session_start reload (R2-F1)", async () => {
	const pool = new HostMcpTransportPool({
		idleTtlMs: 60_000,
		baseFactory: (entry) => makeResourceTransport(entry.name),
	});
	const servers: McpServerEntry[] = [
		{
			name: "eager-docs",
			scope: "global",
			source: "/tmp/mcp.json",
			config: { command: "npx", exposure: "codemode" },
		},
		{
			name: "playwright",
			scope: "global",
			source: "/tmp/mcp.json",
			config: { command: "npx", exposure: "deferred" },
		},
		{
			name: "seq-think",
			scope: "global",
			source: "/tmp/mcp.json",
			config: { command: "npx", exposure: "deferred" },
		},
	];
	const h = makeHarness();
	createLazyMcpExtension({
		transportPool: pool,
		loadConfig: () => ({ servers: [...servers], errors: [] }),
	})(h.pi);

	await h.emit("session_start");
	await vi.waitFor(() => expect(pool.activeCount()).toBe(1));

	// Wake both lazy servers (concurrently & sequentially) without clobbering prompt or resource tools.
	await Promise.all([
		h.emit("tool_call", { toolName: "tool_search", input: { query: "playwright" } }),
		h.emit("tool_call", { toolName: "tool_search", input: { query: "seq-think" } }),
	]);
	expect(pool.activeCount()).toBe(3);

	// Turn 2 before_agent_start must retain ALL 3 servers in sections.mcp_servers.
	const sections: Record<string, string> = {};
	await h.emit("before_agent_start", { systemPromptOptions: { sections } });
	expect(sections.mcp_servers).toContain("mcp__eager_docs");
	expect(sections.mcp_servers).toContain("mcp__playwright");
	expect(sections.mcp_servers).toContain("mcp__seq_think");

	const firstText = (res: Awaited<ReturnType<ToolDefinition["execute"]>> | undefined): string => {
		const block = res?.content?.[0];
		return block && block.type === "text" ? block.text : "";
	};

	// Composite list_mcp_resources aggregates resources from eager-docs, playwright, and seq-think.
	const listTool = h.tools.get("list_mcp_resources");
	expect(listTool).toBeDefined();
	const listRes = await listTool?.execute("tc1", {}, undefined, undefined, h.ctx);
	const listedServers = (JSON.parse(firstText(listRes)) as { resources: Array<{ server: string }> }).resources
		.map((r) => r.server)
		.sort();
	expect(listedServers).toEqual(["eager-docs", "playwright", "seq-think"]);

	// Composite read_mcp_resource routes to the requested server across instances.
	const readTool = h.tools.get("read_mcp_resource");
	const readPlaywright = await readTool?.execute(
		"tc2",
		{ server: "playwright", uri: "res://playwright/doc" },
		undefined,
		undefined,
		h.ctx,
	);
	expect(firstText(readPlaywright)).toContain("body:playwright");

	// Reloading via session_start must dispose all old sub-instances (no leaked transports).
	await h.emit("session_start");
	await vi.waitFor(() => expect(pool.activeCount()).toBe(1));
	await h.emit("session_shutdown");
	expect(pool.activeCount()).toBe(0);
});

it("keeps widest resource exposure (direct > deferred) and preserves structuredContent across lazy wake (R3-F1)", async () => {
	const pool = new HostMcpTransportPool({
		idleTtlMs: 60_000,
		baseFactory: (entry) => makeResourceTransport(entry.name),
	});
	const servers: McpServerEntry[] = [
		{
			name: "eager-direct",
			scope: "global",
			source: "/tmp/mcp.json",
			config: { command: "npx", exposure: "direct" },
		},
		{
			name: "playwright",
			scope: "global",
			source: "/tmp/mcp.json",
			config: { command: "npx", exposure: "deferred" },
		},
	];
	const h = makeHarness();
	createLazyMcpExtension({
		transportPool: pool,
		loadConfig: () => ({ servers: [...servers], errors: [] }),
	})(h.pi);

	await h.emit("session_start");
	await vi.waitFor(() => expect(pool.activeCount()).toBe(1));
	expect(h.tools.get("list_mcp_resources")?.exposure).toBe("direct");

	await h.emit("tool_call", { toolName: "tool_search", input: { query: "playwright" } });
	expect(pool.activeCount()).toBe(2);
	expect(h.tools.get("list_mcp_resources")?.exposure).toBe("direct");

	const res = (await h.tools.get("list_mcp_resources")?.execute("tc1", {}, undefined, undefined, h.ctx)) as {
		structuredContent?: { resources?: Array<{ server: string }> };
	};
	expect(res.structuredContent?.resources?.map((r) => r.server).sort()).toEqual([
		"eager-direct",
		"playwright",
	]);
	await h.emit("session_shutdown");
});

it("recomputes widest exposure on unregisterOwner, skips hidden owners, and merges structuredContent + errors (R3-F1)", async () => {
	const h = makeHarness();
	h.pi.setActiveTools(["tool_search", "list_mcp_resources"]);
	const agg = new McpResourceToolAggregator(h.pi);
	const hiddenExec = vi.fn(async () => ({
		content: [{ type: "text" as const, text: '{"resources":[{"uri":"res://hidden"}]}' }],
		details: {},
	}));
	const makeDef = (
		exposure: ToolDefinition["exposure"],
		structuredContent: Record<string, unknown>,
		exec?: ToolDefinition["execute"],
	): ToolDefinition =>
		({
			name: "list_mcp_resources",
			label: "list_mcp_resources",
			description: "list",
			exposure,
			execute:
				exec ??
				(async () => ({
					content: [{ type: "text" as const, text: "truncated-preview" }],
					structuredContent,
					details: {},
				})),
		}) as unknown as ToolDefinition;

	agg.register("owner-direct", makeDef("direct", { resources: [{ uri: "res://a" }], errors: ["err-a"] }));
	agg.register("owner-deferred", makeDef("deferred", { resources: [{ uri: "res://b" }], errors: ["err-b"] }));
	agg.register("owner-hidden", makeDef("hidden", { resources: [{ uri: "res://h" }] }, hiddenExec));
	expect(h.tools.get("list_mcp_resources")?.exposure).toBe("direct");

	const merged = (await h.tools
		.get("list_mcp_resources")
		?.execute("tc1", {}, undefined, undefined, h.ctx)) as {
		structuredContent?: { resources?: Array<{ uri: string }>; errors?: string[] };
	};
	expect(hiddenExec).not.toHaveBeenCalled();
	expect(merged.structuredContent).toEqual({
		resources: [{ uri: "res://a" }, { uri: "res://b" }],
		errors: ["err-a", "err-b"],
	});

	agg.unregisterOwner("owner-direct");
	expect(h.tools.get("list_mcp_resources")?.exposure).toBe("deferred");
	expect(h.pi.getActiveTools()).not.toContain("list_mcp_resources");

	agg.unregisterOwner("owner-deferred");
	expect(h.tools.get("list_mcp_resources")?.exposure).toBe("hidden");
});

it("enforces TurnGatePolicy in before_agent_start and tool_call without leaking or waking disabled lazy MCP servers", async () => {
	const h = makeHarness();
	let activePolicy: TurnGatePolicy = { disabledTools: ["tool_search", "mcp__open-targets"] };
	(h.pi as unknown as { events: { emit: (ch: string, payload: unknown) => void } }).events = {
		emit: (ch: string, payload: unknown) => {
			if (ch === TURN_GATE_POLICY_CHANNEL) (payload as TurnGatePolicyRequest).policy = activePolicy;
		},
	};
	(h.ctx as unknown as { sessionManager: { getSessionId: () => string } }).sessionManager = {
		getSessionId: () => "sess-lazy-gate",
	};
	h.pi.setActiveTools(["read"]);
	const pool = new HostMcpTransportPool({
		idleTtlMs: 60_000,
		baseFactory: (entry) => makeResourceTransport(entry.name),
	});
	createLazyMcpExtension({
		transportPool: pool,
		loadConfig: () => ({
			servers: [
				{
					name: "open_targets",
					scope: "global",
					source: "/tmp/mcp.json",
					config: { command: "npx", exposure: "deferred" },
				},
				{
					name: "playwright",
					scope: "global",
					source: "/tmp/mcp.json",
					config: { command: "npx", exposure: "deferred" },
				},
			],
			errors: [],
		}),
	})(h.pi);

	await h.emit("session_start");
	const sections: Record<string, string> = {};
	await h.emit("before_agent_start", { systemPromptOptions: { sections } });
	expect(h.pi.getActiveTools()).not.toContain("tool_search");
	expect(sections.mcp_servers ?? "").not.toContain("open_targets");
	expect(sections.mcp_servers ?? "").toContain("playwright");

	await h.emit("tool_call", { toolName: "tool_search", input: { query: "playwright" } });
	expect(pool.activeCount()).toBe(0);

	activePolicy = { allowedTools: ["tool_search", "mcp__playwright__playwright_run"] };
	await h.emit("tool_call", { toolName: "tool_search", input: { query: "open_targets" } });
	expect(pool.activeCount()).toBe(0);
	await h.emit("tool_call", { toolName: "tool_search", input: { query: "playwright" } });
	expect(pool.activeCount()).toBe(1);
	await h.emit("session_shutdown");
});
