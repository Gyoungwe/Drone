import type { JsonRpcMessage, McpTransport, McpTransportMessageListener } from "@earendil-works/pi-mcp";
import { expect, it, vi } from "vitest";
import { createLazyMcpExtension, isDeferredOnlyMcpServer } from "./mcp-lazy-extension";
import { HostMcpTransportPool } from "./mcp-transport-pool";
import type { ExtensionAPI, ExtensionContext, LoadedMcpConfig, McpServerEntry } from "./sdk";

function makeDeferredEntry(name: string, command = "npx", args: string[] = []): McpServerEntry {
	return {
		name,
		scope: "global",
		source: "/tmp/mcp.json",
		config: {
			command,
			args,
			exposure: "deferred",
		},
	};
}

function makeFakeTransport(serverName: string, closedList: string[]): McpTransport {
	const messageListeners = new Set<McpTransportMessageListener>();
	const closeListeners = new Set<() => void>();
	let isClosed = false;
	return {
		async start() {
			// Ready immediately in deterministic unit test.
		},
		async send(message: unknown) {
			const msg = message as { id?: unknown; method?: string };
			if (msg.id === undefined) return;
			const respond = (result: unknown) => {
				queueMicrotask(() => {
					for (const fn of messageListeners) {
						fn({ jsonrpc: "2.0", id: msg.id, result } as JsonRpcMessage);
					}
				});
			};
			if (msg.method === "initialize") {
				respond({
					protocolVersion: "2025-03-26",
					capabilities: { tools: {} },
					serverInfo: { name: serverName, version: "1.0.0" },
				});
			} else if (msg.method === "tools/list") {
				respond({
					tools: [
						{
							name: "ping",
							description: `Ping ${serverName}`,
							inputSchema: { type: "object", properties: {} },
						},
					],
				});
			} else {
				respond({ content: [{ type: "text", text: `ok:${serverName}` }] });
			}
		},
		async close() {
			if (isClosed) return;
			isClosed = true;
			closedList.push(serverName);
			for (const fn of closeListeners) fn();
		},
		onMessage(listener) {
			messageListeners.add(listener);
			return () => messageListeners.delete(listener);
		},
		onError() {
			return () => undefined;
		},
		onClose(listener) {
			closeListeners.add(listener);
			return () => closeListeners.delete(listener);
		},
	};
}

function createFakePiHarness() {
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const registeredTools = new Map<string, { name: string; exposure?: string; reachesTools?: unknown }>();
	let activeTools: string[] = [];
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();

	// Simulate built-in tool_search already registered on the session.
	registeredTools.set("tool_search", {
		name: "tool_search",
		exposure: "direct",
		reachesTools: () => "all",
	});
	registeredTools.set("read", { name: "read", exposure: "direct" });
	activeTools = ["read"];

	const pi = {
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool(def: { name: string; exposure?: string; reachesTools?: unknown }) {
			registeredTools.set(def.name, def);
		},
		registerToolRenderer: () => undefined,
		registerCommand(name: string, cmd: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
			commands.set(name, cmd);
		},
		getAllTools: () => [...registeredTools.values()],
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => {
			activeTools = [...names];
		},
		getMcpServers: () => [],
		registerPendingNamespace: () => undefined,
		getPendingNamespaces: () => [],
	} as unknown as ExtensionAPI;

	const ctx = {
		cwd: "/tmp/project",
		mode: "rpc",
		isProjectTrusted: () => false,
		ui: {
			notify: vi.fn(),
			setStatus: vi.fn(),
		},
	} as unknown as ExtensionContext;

	const emit = async (eventName: string, event: unknown = {}) => {
		for (const handler of handlers.get(eventName) ?? []) {
			await handler(event, ctx);
		}
	};

	return { pi, ctx, emit, registeredTools, commands };
}

it("classifies deferred-only vs direct MCP servers accurately", () => {
	expect(isDeferredOnlyMcpServer(makeDeferredEntry("playwright"))).toBe(true);
	expect(
		isDeferredOnlyMcpServer({
			...makeDeferredEntry("direct-one"),
			config: { command: "node", args: [], exposure: "direct" },
		}),
	).toBe(false);
	expect(
		isDeferredOnlyMcpServer({
			...makeDeferredEntry("mixed"),
			config: { command: "node", args: [], exposure: "deferred", toolExposure: { open: "direct" } },
		}),
	).toBe(false);
	expect(
		isDeferredOnlyMcpServer({
			...makeDeferredEntry("mixed-codemode"),
			config: { command: "node", args: [], exposure: "deferred", toolExposure: { script: "codemode" } },
		}),
	).toBe(false);
	expect(
		isDeferredOnlyMcpServer({
			...makeDeferredEntry("disabled"),
			config: { command: "node", args: [], exposure: "deferred", enabled: false },
		}),
	).toBe(false);
});

it("spawns 0 deferred MCP child processes across 6 sessions that never invoke them", async () => {
	const spawned: string[] = [];
	const closed: string[] = [];
	const pool = new HostMcpTransportPool({
		idleTtlMs: 60_000,
		baseFactory: (entry) => {
			spawned.push(entry.name);
			return makeFakeTransport(entry.name, closed);
		},
	});

	const config: LoadedMcpConfig = {
		servers: [
			makeDeferredEntry("playwright", "npx", ["-y", "@playwright/mcp@latest"]),
			makeDeferredEntry("sequential-thinking", "npx", [
				"-y",
				"@modelcontextprotocol/server-sequential-thinking",
			]),
		],
		errors: [],
	};

	const harnesses = [];
	for (let i = 0; i < 6; i += 1) {
		const h = createFakePiHarness();
		const factory = createLazyMcpExtension({
			transportPool: pool,
			loadConfig: () => ({ ...config, servers: [...config.servers] }),
		});
		factory(h.pi);
		await h.emit("session_start");
		const sections: Record<string, string> = {};
		await h.emit("before_agent_start", { systemPromptOptions: { sections } });
		// Prompt advertises deferred servers and activates tool_search, yet spawns 0 processes.
		expect(sections.mcp_servers).toContain("mcp__playwright");
		expect(sections.mcp_servers).toContain("mcp__sequential_thinking");
		expect(h.pi.getActiveTools()).toContain("tool_search");
		// Searching an already-active built-in tool must not wake deferred MCP servers either.
		await h.emit("tool_call", { toolName: "tool_search", input: { query: "read" } });
		harnesses.push(h);
	}

	await new Promise((r) => setTimeout(r, 25));
	expect(spawned).toEqual([]);
	expect(pool.spawnCount()).toBe(0);
	expect(pool.activeCount()).toBe(0);

	for (const h of harnesses) await h.emit("session_shutdown");
});

it("lazily spawns only the targeted deferred server on first use and reaps on idle TTL or shutdown", async () => {
	const spawned: string[] = [];
	const closed: string[] = [];
	const pool = new HostMcpTransportPool({
		idleTtlMs: 40,
		baseFactory: (entry) => {
			spawned.push(entry.name);
			return makeFakeTransport(entry.name, closed);
		},
	});

	const config: LoadedMcpConfig = {
		servers: [makeDeferredEntry("playwright"), makeDeferredEntry("sequential-thinking")],
		errors: [],
	};

	const h = createFakePiHarness();
	const factory = createLazyMcpExtension({
		transportPool: pool,
		loadConfig: () => ({ ...config, servers: [...config.servers] }),
	});
	factory(h.pi);
	await h.emit("session_start");
	expect(spawned).toEqual([]);

	// First real tool_search for playwright spawns ONLY playwright, leaving sequential-thinking unspawned.
	await h.emit("tool_call", { toolName: "tool_search", input: { query: "playwright" } });
	expect(spawned).toEqual(["playwright"]);
	expect(pool.activeCount()).toBe(1);
	expect(h.registeredTools.has("mcp__playwright__ping")).toBe(true);

	// Idle TTL reaps the inactive transport automatically.
	await vi.waitFor(() => expect(pool.activeCount()).toBe(0));
	expect(closed).toContain("playwright");

	// Calling sequential-thinking lazily spawns it, then session_shutdown cleans it up immediately.
	await h.emit("tool_call", { toolName: "mcp__sequential_thinking__ping", input: {} });
	expect(spawned).toEqual(["playwright", "sequential-thinking"]);
	expect(pool.activeCount()).toBe(1);

	await h.emit("session_shutdown");
	expect(pool.activeCount()).toBe(0);
	expect(closed).toContain("sequential-thinking");
});

it("protects long-running in-flight MCP requests from idle TTL eviction and coalesces concurrent lazy wakes", async () => {
	const spawned: string[] = [];
	const closed: string[] = [];
	let releaseSlowReply: (() => void) | undefined;
	const pool = new HostMcpTransportPool({
		idleTtlMs: 30,
		baseFactory: (entry) => {
			spawned.push(entry.name);
			const base = makeFakeTransport(entry.name, closed);
			const messageListeners = new Set<McpTransportMessageListener>();
			base.onMessage((msg) => {
				for (const fn of messageListeners) fn(msg);
			});
			return {
				...base,
				onMessage(listener) {
					messageListeners.add(listener);
					return () => messageListeners.delete(listener);
				},
				async send(message: unknown) {
					const msg = message as { id?: unknown; method?: string };
					if (msg.method === "tools/call" && msg.id !== undefined) {
						releaseSlowReply = () => {
							for (const fn of messageListeners) {
								fn({
									jsonrpc: "2.0",
									id: msg.id,
									result: { content: [{ type: "text", text: "slow-ok" }] },
								} as JsonRpcMessage);
							}
						};
						return;
					}
					await base.send(message as JsonRpcMessage);
				},
			};
		},
	});

	// 1. In-flight request lasting > idleTtlMs must NOT be killed mid-flight.
	const factory = pool.factoryForScope("scope-inflight");
	const transport = factory(makeDeferredEntry("slow-tool"), "/tmp", undefined);
	const received: JsonRpcMessage[] = [];
	transport.onMessage((msg) => received.push(msg));
	await transport.start();
	await transport.send({ jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "slow" } });
	await new Promise((r) => setTimeout(r, 70));
	expect(pool.activeCount("scope-inflight")).toBe(1);
	expect(closed).toEqual([]);
	// Once response arrives, idle TTL reaps the now-idle transport.
	releaseSlowReply?.();
	expect(received).toHaveLength(1);
	await vi.waitFor(() => expect(pool.activeCount("scope-inflight")).toBe(0));
	expect(closed).toEqual(["slow-tool"]);

	// 2. Concurrent tool_search & mcp__* calls for the same lazy server coalesce to 1 spawn.
	spawned.length = 0;
	const h = createFakePiHarness();
	const lazyExt = createLazyMcpExtension({
		transportPool: pool,
		loadConfig: () => ({
			servers: [makeDeferredEntry("playwright"), makeDeferredEntry("sequential-thinking")],
			errors: [],
		}),
	});
	lazyExt(h.pi);
	await h.emit("session_start");
	await Promise.all([
		h.emit("tool_call", { toolName: "tool_search", input: { query: "select:mcp__playwright__ping" } }),
		h.emit("tool_call", { toolName: "mcp__playwright__ping", input: {} }),
	]);
	expect(spawned).toEqual(["playwright"]);
	await h.emit("session_shutdown");
});

it("wakes deferred MCP on semantic tool_search queries, shows /mcp status before wake, and preserves scope (F4)", async () => {
	const spawned: string[] = [];
	const closed: string[] = [];
	const pool = new HostMcpTransportPool({
		idleTtlMs: 60_000,
		baseFactory: (entry) => {
			spawned.push(entry.name);
			return makeFakeTransport(entry.name, closed);
		},
	});
	const h = createFakePiHarness();
	// Add a built-in deferred tool whose name contains "on" ("citation_verify") to verify no substring starvation.
	h.registeredTools.set("citation_verify", { name: "citation_verify", exposure: "deferred" });

	const factory = createLazyMcpExtension({
		transportPool: pool,
		loadConfig: () => ({
			servers: [makeDeferredEntry("playwright")],
			errors: [],
		}),
	});
	factory(h.pi);
	await h.emit("session_start");

	// Before wake, /mcp status lists playwright as deferred/lazy without spawning it or claiming none configured.
	await h.commands.get("mcp")?.handler("", h.ctx);
	const notifyCalls = (h.ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
	expect(notifyCalls[0]).toContain("playwright");
	expect(notifyCalls[0]).not.toContain("No MCP servers configured");
	expect(spawned).toEqual([]);

	// Exact deferred tool name does NOT wake playwright.
	await h.emit("tool_call", { toolName: "tool_search", input: { query: "citation_verify" } });
	expect(spawned).toEqual([]);

	// Natural-language semantic query containing "on" MUST wake playwright (no substring collision starvation).
	await h.emit("tool_call", { toolName: "tool_search", input: { query: "click element on page" } });
	expect(spawned).toEqual(["playwright"]);
	expect(h.registeredTools.has("mcp__playwright__ping")).toBe(true);

	// After wake, /mcp status reports connected server with its original global scope (not "extension").
	await h.commands.get("mcp")?.handler("", h.ctx);
	const afterStatus = String((h.ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] ?? "");
	expect(afterStatus).toContain("playwright");
	expect(afterStatus).toContain("connected");
	expect(afterStatus).not.toContain("extension");

	await h.emit("session_shutdown");
	expect(pool.activeCount()).toBe(0);
});
