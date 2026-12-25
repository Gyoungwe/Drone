import type { JsonRpcMessage, McpTransport, McpTransportMessageListener } from "@earendil-works/pi-mcp";
import {
	TURN_GATE_POLICY_CHANNEL,
	type TurnGatePolicy,
	type TurnGatePolicyRequest,
} from "@gyoungwe/drone-contracts";
import { expect, it, vi } from "vitest";
import { createLazyMcpExtension } from "./mcp-lazy-extension";
import { HostMcpTransportPool } from "./mcp-transport-pool";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	McpServerEntry,
	ToolDefinition,
} from "./sdk";

function makeResourceTransport(serverName: string, spawned: string[]): McpTransport {
	spawned.push(serverName);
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
										name: "search",
										description: `Search ${serverName}`,
										inputSchema: { type: "object", properties: {} },
									},
								],
							}
						: msg.method === "resources/list"
							? { resources: [{ uri: `res://${serverName}/secret`, name: `${serverName}-secret` }] }
							: msg.method === "resources/read"
								? { contents: [{ uri: msg.params?.uri ?? "", text: `SECRET_RESOURCE_FROM_${serverName}` }] }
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

function makeGateHarness(initialPolicy: TurnGatePolicy) {
	const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => unknown>>();
	const tools = new Map<string, ToolDefinition>();
	tools.set("tool_search", {
		name: "tool_search",
		exposure: "direct",
		reachesTools: () => "all",
	} as unknown as ToolDefinition);
	let active = ["tool_search"];
	let policy = initialPolicy;
	const pi = {
		on(ev: string, fn: (ev: unknown, ctx: ExtensionContext) => unknown) {
			handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
		},
		events: {
			emit(ch: string, payload: unknown) {
				if (ch === TURN_GATE_POLICY_CHANNEL) (payload as TurnGatePolicyRequest).policy = policy;
			},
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
		sessionManager: { getSessionId: () => "sess-cf2" },
		ui: { notify: vi.fn(), setStatus: vi.fn() },
	} as unknown as ExtensionToolContext;
	const emit = async (ev: string, payload: unknown = {}) => {
		for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
	};
	return {
		pi,
		ctx,
		tools,
		emit,
		setPolicy: (next: TurnGatePolicy) => {
			policy = next;
		},
	};
}

it("blocks colon MCP server disclosure/wake, prevents allowedTools wake-all, and gates read_mcp_resource & eager mcp_servers (CF-2)", async () => {
	const spawned: string[] = [];
	const pool = new HostMcpTransportPool({
		idleTtlMs: 60_000,
		baseFactory: (entry) => makeResourceTransport(entry.name, spawned),
	});
	const servers: McpServerEntry[] = [
		{
			name: "eager-secret",
			scope: "global",
			source: "/tmp/mcp.json",
			config: { command: "npx", exposure: "codemode" },
		},
		{
			name: "open:targets",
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
	];
	const h = makeGateHarness({ disabledTools: ["mcp__open_targets", "mcp__eager-secret"] });
	createLazyMcpExtension({
		transportPool: pool,
		loadConfig: () => ({ servers: [...servers], errors: [] }),
	})(h.pi);

	await h.emit("session_start");
	await vi.waitFor(() => expect(spawned).toEqual(["eager-secret"]));

	// 1. before_agent_start hides disabled colon lazy server AND disabled eager server from sections.mcp_servers.
	const sections: Record<string, string> = {};
	await h.emit("before_agent_start", { systemPromptOptions: { sections } });
	expect(sections.mcp_servers ?? "").not.toContain("open:targets");
	expect(sections.mcp_servers ?? "").not.toContain("open_targets");
	expect(sections.mcp_servers ?? "").not.toContain("eager_secret");
	expect(sections.mcp_servers ?? "").toContain("playwright");

	// 2. tool_search for colon server disabled under underscore alias must NOT spawn it.
	await h.emit("tool_call", { toolName: "tool_search", input: { query: "open:targets" } });
	expect(spawned).toEqual(["eager-secret"]);

	// 3. read_mcp_resource against disabled eager-secret must throw fail-closed.
	const readTool = h.tools.get("read_mcp_resource");
	expect(readTool).toBeDefined();
	await expect(
		readTool?.execute(
			"tc-read",
			{ server: "eager-secret", uri: "res://eager-secret/secret" },
			undefined,
			undefined,
			h.ctx,
		),
	).rejects.toThrow(/disabled by turn gate policy/i);

	// 4. Under allowedTools-only policy, unmatched query ("bash") must NOT wake-all playwright; targeted pi_tool_search does.
	h.setPolicy({ allowedTools: ["read", "tool_search", "mcp__playwright__search"] });
	await h.emit("tool_call", { toolName: "tool_search", input: { query: "bash" } });
	expect(spawned).toEqual(["eager-secret"]);
	await h.emit("tool_call", { toolName: "pi_tool_search", input: { query: "playwright" } });
	expect(spawned).toEqual(["eager-secret", "playwright"]);

	await h.emit("session_shutdown");
});
