import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import {
	createDroneToolSearchExtension,
	DRONE_MCP_IDLE_EVICT_TURNS,
	type DroneToolSearchOptions,
} from "./tool-search-wrapper";

const compactEvictionMcpTools = [
	{ name: "read", description: "Read local files", exposure: "direct" as const },
	{ name: "bash", description: "Run shell commands", exposure: "direct" as const },
	{
		name: "mcp__preset__always_on",
		description: "Pre-active MCP tool not loaded via tool_search",
		exposure: "direct" as const,
	},
	{
		name: "mcp__alpha__unused_query",
		description: "External alpha MCP unused tool",
		exposure: "deferred" as const,
	},
	{
		name: "mcp__beta__used_query",
		description: "External beta MCP used tool",
		exposure: "deferred" as const,
	},
	{
		name: "evidence_freeze_plan",
		description: "Built-in deferred evidence tool",
		exposure: "deferred" as const,
	},
];

function setupHarness(initialActive: string[], options?: DroneToolSearchOptions) {
	let active = [...initialActive];
	let registered: ToolDefinition | undefined;
	const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
	const pi = {
		getActiveTools: () => [...active],
		setActiveTools: (next: string[]) => {
			active = [...next];
		},
		getAllTools: () =>
			compactEvictionMcpTools.map((t) => ({
				name: t.name,
				description: t.description,
				exposure: t.exposure,
				parameters: Type.Object({}),
				sourceInfo: {
					path: "<test>",
					source: "test",
					scope: "user" as const,
					origin: "top-level" as const,
				},
			})),
		registerTool: (def: ToolDefinition) => {
			registered = def;
		},
		on: (event: string, handler: (event: unknown, ctx?: unknown) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {
				const cur = handlers.get(event);
				if (cur)
					handlers.set(
						event,
						cur.filter((h) => h !== handler),
					);
			};
		},
	} as unknown as ExtensionAPI;

	const ext = createDroneToolSearchExtension(options);
	if (typeof ext === "function") ext(pi);
	else ext.factory(pi);
	if (!registered) throw new Error("tool_search was not registered");
	return {
		tool: registered,
		getActive: () => active,
		emit: (event: string, payload: unknown = {}) => {
			for (const handler of handlers.get(event) ?? []) handler(payload, {});
		},
	};
}

describe("createDroneToolSearchExtension compact eviction", () => {
	it("evicts unused tool_search-activated external MCP tools on session_compact while keeping used MCP and built-ins", async () => {
		const { tool, getActive, emit } = setupHarness(["tool_search", "read", "bash", "mcp__preset__always_on"]);
		for (const query of ["mcp__alpha__unused_query", "mcp__beta__used_query", "evidence_freeze_plan"]) {
			await tool.execute("call", { query } as never, undefined as never, undefined, {} as never);
		}
		emit("tool_call", { toolName: "mcp__beta__used_query" });
		emit("turn_start");
		expect(getActive()).toContain("mcp__alpha__unused_query");

		emit("session_compact");
		expect(getActive()).not.toContain("mcp__alpha__unused_query");
		expect(getActive()).toEqual(
			expect.arrayContaining([
				"tool_search",
				"read",
				"bash",
				"mcp__preset__always_on",
				"mcp__beta__used_query",
				"evidence_freeze_plan",
			]),
		);

		const reloaded = await tool.execute(
			"reload",
			{ query: "mcp__alpha__unused_query" } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		expect((reloaded.details as { loaded: string[] }).loaded).toEqual(["mcp__alpha__unused_query"]);
		expect(getActive()).toContain("mcp__alpha__unused_query");
	});

	it("evicts stale previously-used MCP tools on session_compact after idleEvictTurns and tracks fallback baseDef loads", async () => {
		const { tool, getActive, emit } = setupHarness(["tool_search", "read"], {
			listConfiguredMcpServers: () => [],
		});
		await tool.execute(
			"fallback",
			{ query: "external beta used", limit: 1 } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		expect(getActive()).toContain("mcp__beta__used_query");

		emit("tool_execution_start", { toolName: "mcp__beta__used_query" });
		for (let i = 0; i < DRONE_MCP_IDLE_EVICT_TURNS - 1; i += 1) emit("turn_start");
		emit("session_compact");
		expect(getActive()).toContain("mcp__beta__used_query");

		emit("turn_start");
		emit("session_compact");
		expect(getActive()).not.toContain("mcp__beta__used_query");
		expect(getActive()).toEqual(["tool_search", "read"]);
	});

	it("resets tracked MCP state cleanly on session_shutdown and session_start, and sanitizes invalid idleEvictTurns", async () => {
		const { tool, getActive, emit } = setupHarness(["tool_search", "read"], { idleEvictTurns: 0 });
		await tool.execute(
			"shut",
			{ query: "mcp__alpha__unused_query" } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		emit("tool_call", { toolName: "mcp__alpha__unused_query" });
		emit("session_compact");
		expect(getActive()).toContain("mcp__alpha__unused_query");

		emit("session_start");
		emit("session_compact");
		expect(getActive()).toContain("mcp__alpha__unused_query");

		emit("session_shutdown");
		emit("session_compact");
		expect(getActive()).toContain("mcp__alpha__unused_query");
	});
});
