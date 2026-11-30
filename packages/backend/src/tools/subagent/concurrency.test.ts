import { describe, expect, it, vi } from "vitest";
import type { SingleResult } from "./runner";

const probe = vi.hoisted(() => ({ running: 0, peak: 0 }));

vi.mock("./agents", () => ({
	discoverAgents: async () => [{ name: "scout", source: "builtin" }],
	findAgent: (agents: Array<{ name: string }>, name: string) => agents.find((agent) => agent.name === name),
}));
vi.mock("./runner", () => ({
	runSubagent: async (_deps: unknown, input: { task: string }): Promise<SingleResult> => {
		probe.running += 1;
		probe.peak = Math.max(probe.peak, probe.running);
		await new Promise((resolve) => setTimeout(resolve, 5));
		probe.running -= 1;
		return {
			agent: "scout",
			task: input.task,
			exitCode: 0,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: { tokens: 0 } },
			artifactPaths: {},
		} as SingleResult;
	},
}));

const { makeSubagentTool } = await import("./tool");

describe("subagent concurrency default", () => {
	it("runs parallel tasks one at a time", async () => {
		const tool = makeSubagentTool({} as never);
		const ctx = {
			cwd: "/tmp",
			hasUI: false,
			model: undefined,
			isProjectTrusted: () => false,
			sessionManager: { getSessionId: () => "parent" },
		};
		const tasks = ["a", "b", "c"].map((task) => ({ agent: "scout", task }));
		const result = await tool.execute("call", { tasks }, undefined, undefined, ctx as never);
		expect(probe.peak).toBe(1);
		expect((result.details as { results: unknown[] }).results).toHaveLength(3);
	});
});
