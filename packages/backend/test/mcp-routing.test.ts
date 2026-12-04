import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { McpStatus } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { MCP_STATUS_EVENT } from "../src/mcp/native-extension";
import { createHostEventBus, type SessionExtensionDependencies } from "../src/session-engine/extensions";

describe("native MCP host routing and status forwarding", () => {
	it("mounts native MCP and policy extensions only on non-readOnly main sessions, not bot sub-sessions", () => {
		const construction = readFileSync(resolve(__dirname, "../src/services/session-construction.ts"), "utf8");
		const subagentRunner = readFileSync(resolve(__dirname, "../src/tools/subagent/runner.ts"), "utf8");
		expect(construction).toContain("createNativeMcpExtension()");
		expect(construction).toContain("createMcpPolicyExtension()");
		expect(subagentRunner).not.toContain("createNativeMcpExtension");
		expect(subagentRunner).not.toContain("createMcpExtension");
	});

	it("forwards drone:mcp/status/v1 events from the native MCP extension to setMcpStatus", () => {
		const seen: Array<{ cwd: string; status: McpStatus }> = [];
		const bus = createHostEventBus(
			{
				runtime: {} as SessionExtensionDependencies["runtime"],
				traces: {} as SessionExtensionDependencies["traces"],
				getModelRuntime: async () => ({}) as never,
				getSubagentModel: async () => undefined,
				onEvent: () => undefined,
				setMcpStatus: (cwd, status) => seen.push({ cwd, status }),
			},
			"/tmp/T778/project",
		);
		const snapshot: McpStatus = {
			version: 1,
			servers: [{ name: "echo", status: "connected", toolCount: 1, disabled: false }],
			totalTools: 1,
			totalResources: 0,
			connectedCount: 1,
			disabledCount: 0,
			runtime: "running",
		};
		bus.emit(MCP_STATUS_EVENT, snapshot);
		expect(seen).toEqual([{ cwd: "/tmp/T778/project", status: snapshot }]);
	});

	it("keeps legacy pi-mcp-adapter/status/v1 listener working during transition", () => {
		const seen: Array<{ cwd: string; status: McpStatus }> = [];
		const bus = createHostEventBus(
			{
				runtime: {} as SessionExtensionDependencies["runtime"],
				traces: {} as SessionExtensionDependencies["traces"],
				getModelRuntime: async () => ({}) as never,
				getSubagentModel: async () => undefined,
				onEvent: () => undefined,
				setMcpStatus: (cwd, status) => seen.push({ cwd, status }),
			},
			"/tmp/T778/legacy",
		);
		const snapshot: McpStatus = {
			version: 1,
			servers: [],
			totalTools: 0,
			totalResources: 0,
			connectedCount: 0,
			disabledCount: 0,
			runtime: "running",
		};
		bus.emit("pi-mcp-adapter/status/v1", snapshot);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.cwd).toBe("/tmp/T778/legacy");
	});
});
