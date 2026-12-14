import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { tracker, watchCapabilities } from "./capabilities.ts";
import { createRouterState } from "./router.ts";

it("projects only capability metadata and counts repeated calls across one turn", () => {
	const records: unknown[] = [];
	const events = tracker((value) => records.push(value));
	const server = {
		kind: "mcp",
		name: "papers",
		origin: "/private/run",
		tools: ["mcp__papers__lookup"],
	} as const;
	events.start("call-1", "mcp__papers__lookup", [server]);
	events.end("call-1", false);
	events.start("call-2", "mcp__papers__lookup", [server]);
	events.end("call-2", true);
	expect(records).toHaveLength(4);
	expect(records[3]).toEqual({
		v: 1,
		turnId: expect.any(String),
		kind: "mcp",
		name: "lookup",
		source: "papers",
		count: 2,
		status: "error",
	});
	expect(JSON.stringify(records)).not.toContain("/private");
	expect(() => tracker(() => undefined).end("missing", false)).not.toThrow();
});

function setupAggregatedCapabilityHarness() {
	const handlers = new Map<string, (event: unknown) => void>();
	const realtime: unknown[] = [];
	const persisted: unknown[] = [];
	const pi = {
		on: (event: string, fn: (event: unknown) => void) => {
			handlers.set(event, fn);
			return () => undefined;
		},
		events: { emit: (_ch: string, data: unknown) => realtime.push(data) },
		appendEntry: (_ch: string, data: unknown) => persisted.push(data),
	} as unknown as ExtensionAPI;

	const state = createRouterState();
	state.entries = [
		{
			key: "mcp:string-mcp",
			kind: "mcp",
			name: "string-mcp",
			description: "STRING",
			origin: "mcp.json",
			scope: "user",
			readiness: "configured",
			tools: [],
			fingerprint: "fp1",
			domain: "bio-databases",
			domainSource: "rule",
			brief: "STRING",
		},
		{
			key: "tool:codemode",
			kind: "tool",
			name: "codemode",
			description: "Codemode",
			origin: "pi-codemode",
			scope: "user",
			tools: ["codemode"],
			fingerprint: "fp2",
			domain: "lab-engineering",
			domainSource: "rule",
			brief: "Codemode",
		},
	];
	watchCapabilities(pi, state);
	return { handlers, realtime, persisted };
}

it("aggregates persisted capability entries per turn while preserving realtime emits and classifying mcp__* tools", () => {
	const { handlers, realtime, persisted } = setupAggregatedCapabilityHarness();

	handlers.get("before_agent_start")?.({});
	for (let i = 1; i <= 3; i += 1) {
		handlers.get("tool_execution_start")?.({ toolCallId: `cm-${i}`, toolName: "codemode" });
		handlers.get("tool_execution_end")?.({ toolCallId: `cm-${i}`, isError: i === 3 });
	}
	handlers.get("tool_execution_start")?.({ toolCallId: "m-1", toolName: "mcp__string_mcp__get_network" });
	handlers.get("tool_execution_end")?.({ toolCallId: "m-1", isError: false });
	handlers.get("tool_execution_start")?.({ toolCallId: "m-2", toolName: "mcp__string_mcp__get_network" });
	handlers.get("tool_execution_end")?.({ toolCallId: "m-2", isError: false, cancelled: true });

	expect(realtime).toHaveLength(10);
	expect(persisted).toHaveLength(0);

	handlers.get("agent_end")?.({});
	expect(persisted).toHaveLength(2);
	expect(persisted).toContainEqual(
		expect.objectContaining({
			v: 1,
			kind: "extension-tool",
			name: "codemode",
			count: 3,
			okCount: 2,
			errorCount: 1,
			cancelledCount: 0,
			pendingCount: 0,
			status: "error",
		}),
	);
	expect(persisted).toContainEqual(
		expect.objectContaining({
			v: 1,
			kind: "mcp",
			source: "string-mcp",
			name: "get_network",
			count: 2,
			okCount: 1,
			errorCount: 0,
			cancelledCount: 1,
			pendingCount: 0,
			status: "error",
		}),
	);
});
